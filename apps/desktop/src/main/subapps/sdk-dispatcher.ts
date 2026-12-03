import type { JsonValue } from "@earendil-works/chord"
import type { SubappInstallation, SubappSdkRequest } from "@pi/shared-types"
import type { SubappJobResource } from "./job-resource-governor.ts"

import { appendFile, mkdir, readdir, readFile, realpath } from "node:fs/promises"
import path from "node:path"

import { StorageBroker } from "./storage-broker.ts"
import type { SubappAiProfile } from "./ai-session-manager.ts"
import type { SubappSdkDispatcher } from "./electron-runtime-adapter.ts"
import { SubappPackageError } from "./package-store.ts"

/** M2 低风险 SDK dispatcher：每次按 installation grant 重新授权，不缓存 grant 判定。 */
export class SubappSdkBrokerDispatcher implements SubappSdkDispatcher {
  readonly #dataRoot: string
  readonly #storage = new Map<string, StorageBroker>()
  readonly #workspace: { id: string; root: string }
  readonly #auditFile: string
  readonly #aiRun?: (input: { installation: SubappInstallation; sessionName: string; profile: SubappAiProfile; prompt: string; signal?: AbortSignal }) => Promise<{ output: string; chargedTokens: number }>
  readonly #charge?: (input: { installationId: string; jobId: string; resource: SubappJobResource; amount: number }) => void

  constructor(dataRoot: string, workspace: { id: string; root: string }, aiRun?: (input: { installation: SubappInstallation; sessionName: string; profile: SubappAiProfile; prompt: string; signal?: AbortSignal }) => Promise<{ output: string; chargedTokens: number }>, charge?: (input: { installationId: string; jobId: string; resource: SubappJobResource; amount: number }) => void) {
    this.#dataRoot = dataRoot
    this.#workspace = { id: workspace.id, root: path.resolve(workspace.root) }
    this.#auditFile = path.join(path.resolve(dataRoot), "subapps", "audit", "sdk.jsonl")
    this.#aiRun = aiRun
    this.#charge = charge
  }

  async dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; jobId?: string; signal?: AbortSignal }): Promise<unknown> {
    try {
      const result = await this.#dispatch(input)
      await this.#audit(input, "allowed")
      return result
    } catch (error) {
      await this.#audit(input, error instanceof SubappPackageError ? "denied" : "failed")
      throw error
    }
  }

  async #dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; jobId?: string; signal?: AbortSignal }): Promise<unknown> {
    input.signal?.throwIfAborted()
    const { installation, request } = input
    if (request.operation === "ai.run") {
      if (input.source !== "service") throw new SubappPackageError("AI run 仅允许 Subapp Service Runtime 请求。")
      if (!installation.grant.capabilities.includes("ai.run")) throw new SubappPackageError("用户未授予 ai.run capability。")
      const sessionName = request.payload["sessionName"]
      const profile = request.payload["profile"]
      const prompt = request.payload["prompt"]
      if (typeof sessionName !== "string" || typeof profile !== "string" || typeof prompt !== "string" || !isAiProfile(profile)) throw new SubappPackageError("AI run 参数无效。")
      if (this.#aiRun === undefined) throw new SubappPackageError("Host 未配置 Subapp AI runner。")
      const result = await this.#aiRun({ installation, sessionName, profile: profile as SubappAiProfile, prompt, signal: input.signal })
      input.signal?.throwIfAborted()
      if (input.jobId !== undefined) this.#charge?.({ installationId: installation.installationId, jobId: input.jobId, resource: "aiTokens", amount: result.chargedTokens })
      return { output: result.output }
    }
    if (request.operation === "network.fetch") {
      if (!installation.grant.capabilities.includes("network.fetch")) throw new SubappPackageError("用户未授予 network.fetch capability。")
      const urlText = request.payload["url"]
      const method = request.payload["method"]
      if (typeof urlText !== "string" || typeof method !== "string") throw new SubappPackageError("network 请求参数无效。")
      const url = new URL(urlText)
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new SubappPackageError("Network Broker 只允许 http / https。")
      if (url.username !== "" || url.password !== "") throw new SubappPackageError("Network Broker 不接受 URL 中的凭据。")
      const scope = installation.grant.scopedCapabilities.find(capability => capability.name === "network.fetch")
      const normalizedMethod = method.toUpperCase()
      if (scope === undefined || !scope.scopes.includes(`host:${url.hostname.toLowerCase()}`) || !scope.scopes.includes(`method:${normalizedMethod}`))
        throw new SubappPackageError("网络 host 或 method 不在最终 grant scope 中。")
      const timeout = AbortSignal.timeout(30_000)
      const signal = input.signal === undefined ? timeout : AbortSignal.any([timeout, input.signal])
      const response = await fetch(url, { method: normalizedMethod, redirect: "manual", signal })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {})
        throw new SubappPackageError("Network Broker 不自动跟随重定向。")
      }
      const length = Number(response.headers.get("content-length") ?? "0")
      if (Number.isFinite(length) && length > 1_048_576) {
        await response.body?.cancel().catch(() => {})
        throw new SubappPackageError("网络响应超过 1 MiB 限制。")
      }
      const bytes = await readNetworkBody(response)
      if (input.jobId !== undefined) this.#charge?.({ installationId: installation.installationId, jobId: input.jobId, resource: "networkBytes", amount: bytes.byteLength })
      return { status: response.status, body: new TextDecoder().decode(bytes) }
    }
    if (request.operation === "workspace.read" || request.operation === "workspace.list") {
      const scope = installation.grant.scopedCapabilities.find(capability => capability.name === "workspace.read")
      if (!installation.grant.capabilities.includes("workspace.read") || scope === undefined || !scope.scopes.includes(`workspace:${this.#workspace.id}`))
        throw new SubappPackageError("用户未授予当前工作区的 workspace.read capability。")
      const requestedPath = request.payload["path"]
      if (typeof requestedPath !== "string") throw new SubappPackageError("workspace path 必须是相对字符串。")
      const target = await this.#workspacePath(requestedPath, scope.scopes)
      if (request.operation === "workspace.read") return await readFile(target, { encoding: "utf8", signal: input.signal })
      return (await readdir(target, { withFileTypes: true })).map(entry => entry.name)
    }
    if (request.operation === "system.notify") {
      if (!installation.grant.capabilities.includes("system.notify")) throw new SubappPackageError("用户未授予 system.notify capability。")
      const title = request.payload["title"]
      const body = request.payload["body"]
      if (typeof title !== "string" || typeof body !== "string" || title.length > 120 || body.length > 500)
        throw new SubappPackageError("通知标题或正文无效或超过长度限制。")
      const electron = await import("electron")
      const Notification = electron.Notification
      if (Notification === undefined || !Notification.isSupported()) throw new SubappPackageError("当前平台不支持系统通知。")
      new Notification({ title, body }).show()
      return undefined
    }
    const storage = await this.#storageFor(installation.installationId)
    input.signal?.throwIfAborted()
    if (request.operation === "storage.kv.get" || request.operation === "storage.kv.set") {
      if (!installation.grant.capabilities.includes("storage.kv")) throw new SubappPackageError("用户未授予 storage.kv capability。")
      const key = request.payload["key"]
      if (typeof key !== "string") throw new SubappPackageError("storage key 必须是字符串。")
      if (request.operation === "storage.kv.get") return storage.getKv({ installationId: installation.installationId }, "installation", key)
      const value = request.payload["value"]
      if (!isJsonValue(value)) throw new SubappPackageError("storage value 必须是 JSON 值。")
      storage.setKv({ installationId: installation.installationId }, "installation", key, value)
      return undefined
    }
    if (request.operation === "storage.blobs.put" || request.operation === "storage.blobs.get" || request.operation === "storage.blobs.delete") {
      if (!installation.grant.capabilities.includes("storage.blobs")) throw new SubappPackageError("用户未授予 storage.blobs capability。")
      if (request.operation === "storage.blobs.put") {
        const bytes = request.payload["bytes"]
        if (!(bytes instanceof Uint8Array)) throw new SubappPackageError("blob bytes 必须是 Uint8Array。")
        if (input.jobId !== undefined) this.#charge?.({ installationId: installation.installationId, jobId: input.jobId, resource: "blobBytes", amount: bytes.byteLength })
        return await storage.putBlob({ installationId: installation.installationId }, "installation", bytes)
      }
      const id = request.payload["id"]
      if (typeof id !== "string") throw new SubappPackageError("blob id 必须是字符串。")
      if (request.operation === "storage.blobs.get") return await storage.getBlob({ installationId: installation.installationId }, "installation", id)
      return await storage.deleteBlob({ installationId: installation.installationId }, "installation", id)
    }
    if (request.operation === "storage.records.put" || request.operation === "storage.records.list") {
      if (!installation.grant.capabilities.includes("storage.records")) throw new SubappPackageError("用户未授予 storage.records capability。")
      const collection = request.payload["collection"]
      if (typeof collection !== "string") throw new SubappPackageError("storage collection 必须是字符串。")
      if (request.operation === "storage.records.list") return storage.listRecords({ installationId: installation.installationId }, "installation", collection)
      const key = request.payload["key"]
      const value = request.payload["value"]
      if (typeof key !== "string" || !isJsonValue(value)) throw new SubappPackageError("record key 与 value 无效。")
      storage.putRecord({ installationId: installation.installationId }, "installation", collection, key, value)
      return undefined
    }
    throw new SubappPackageError("该 Subapp SDK capability 尚未启用。")
  }

  async close(): Promise<void> {
    await Promise.all([...this.#storage.values()].map(async storage => await storage.close()))
    this.#storage.clear()
  }

  async closeInstallation(installationId: string): Promise<void> {
    const storage = this.#storage.get(installationId)
    if (storage === undefined) return
    this.#storage.delete(installationId)
    await storage.close()
  }

  async #audit(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest }, outcome: "allowed" | "denied" | "failed"): Promise<void> {
    await mkdir(path.dirname(this.#auditFile), { recursive: true })
    // 只记录 operation 与 payload 的键名，避免把文件内容、Blob、URL query 或密钥写入审计日志。
    const event = { at: Date.now(), installationId: input.installation.installationId, source: input.source, operation: input.request.operation, payloadKeys: Object.keys(input.request.payload).sort(), outcome }
    await appendFile(this.#auditFile, `${JSON.stringify(event)}\n`, "utf8")
  }

  async #workspacePath(requestedPath: string, scopes: readonly string[]): Promise<string> {
    if (path.isAbsolute(requestedPath)) throw new SubappPackageError("workspace path 必须是相对路径。")
    const target = path.resolve(this.#workspace.root, requestedPath)
    if (!target.startsWith(`${this.#workspace.root}${path.sep}`) && target !== this.#workspace.root)
      throw new SubappPackageError("workspace path 越过授权根目录。")
    const roots = scopes.filter(scope => !scope.startsWith("workspace:"))
    if (roots.length > 0 && !roots.some(root => target === path.resolve(this.#workspace.root, root) || target.startsWith(`${path.resolve(this.#workspace.root, root)}${path.sep}`)))
      throw new SubappPackageError("workspace path 不在获授目录 scope 内。")
    // realpath also checks symlinks in intermediate directories, including scoped roots.
    const workspaceRoot = await realpath(this.#workspace.root)
    const actualTarget = await realpath(target)
    const contains = (root: string, candidate: string): boolean => candidate === root || candidate.startsWith(`${root}${path.sep}`)
    if (!contains(workspaceRoot, actualTarget)) throw new SubappPackageError("工作区路径通过符号链接越过授权根目录。")
    if (roots.length > 0) {
      const actualRoots = await Promise.all(roots.map(async root => await realpath(path.resolve(this.#workspace.root, root)).catch(() => undefined)))
      if (!actualRoots.some(root => root !== undefined && contains(workspaceRoot, root) && contains(root, actualTarget)))
        throw new SubappPackageError("工作区路径通过符号链接越过授权目录 scope。")
    }
    return actualTarget
  }

  async #storageFor(installationId: string): Promise<StorageBroker> {
    const existing = this.#storage.get(installationId)
    if (existing !== undefined) return existing
    const storage = await StorageBroker.open({ dataRoot: `${this.#dataRoot}/subapps`, installationId })
    this.#storage.set(installationId, storage)
    return storage
  }
}

const readNetworkBody = async (response: Response): Promise<Uint8Array> => {
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let done = false
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) { done = true; break }
      size += part.value.byteLength
      if (size > 1_048_576) throw new SubappPackageError("网络响应超过 1 MiB 限制。")
      chunks.push(part.value)
    }
    return Buffer.concat(chunks, size)
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

const isAiProfile = (value: string): value is SubappAiProfile => ["analysis", "coding-readonly", "coding-workspace", "coding-git", "coding-networked", "automation"].includes(value)

const isJsonValue = (value: unknown): value is JsonValue => {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true
  if (Array.isArray(value)) return value.every(isJsonValue)
  return typeof value === "object" && Object.values(value).every(isJsonValue)
}
