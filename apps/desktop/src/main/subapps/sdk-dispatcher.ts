import type { JsonValue } from "@earendil-works/chord"
import type { SubappInstallation, SubappJob, SubappJobEvent, SubappJobStatus, SubappRecordModel, SubappSdkRequest, SubappTransactionalEvent } from "@pi/shared-types"
import type { SubappJobResource } from "./job-resource-governor.ts"

import { constants } from "node:fs"
import { createHash } from "node:crypto"
import { appendFile, lstat, mkdir, open, opendir, realpath } from "node:fs/promises"
import path from "node:path"

import { StorageBroker, StorageDeniedError, StorageQuotaError } from "./storage-broker.ts"
import type { SubappAiProfile } from "./ai-session-manager.ts"
import type { SubappSdkDispatcher } from "./electron-runtime-adapter.ts"
import type { SubappJobScheduler } from "./job-scheduler.ts"
import { SubappResourceQuotaError } from "./job-resource-governor.ts"
import { SubappPackageError } from "./package-store.ts"
import { isServiceJson, matchesServiceSchema, validateJsonSchema } from "./service-schema.ts"

const maxWorkspaceFileBytes = 1_048_576
const maxWorkspaceEntries = 5_000
const maxNetworkRequestsPerInstallation = 8
const maxRequestsPerInstallation = 64
type NetworkApproval = { revalidate: () => Promise<boolean>; stillValid: () => boolean }
type NetworkConfirmation = (input: { installation: SubappInstallation; url: URL; method: string; source: "ui" | "service"; jobId?: string; signal: AbortSignal }) => Promise<NetworkApproval | undefined>

/** M2 低风险 SDK dispatcher：每次按 installation grant 重新授权，不缓存 grant 判定。 */
export class SubappSdkBrokerDispatcher implements SubappSdkDispatcher {
  readonly #dataRoot: string
  readonly #storage = new Map<string, Promise<StorageBroker>>()
  readonly #jobEvents = new Map<string, readonly SubappJobEvent[]>()
  readonly #networkRequests = new Map<string, number>()
  readonly #requests = new Map<string, number>()
  readonly #workspace: { id: string; root: string }
  readonly #auditFile: string
  readonly #aiRun?: (input: { installation: SubappInstallation; sessionName: string; profile: SubappAiProfile; prompt: string; signal?: AbortSignal; jobId?: string; occurrenceId?: string }) => Promise<{ output: string; textOutput?: string; chargedTokens: number }>
  readonly #charge?: (input: { installationId: string; jobId?: string; occurrenceId?: string; resource: SubappJobResource; amount: number; consumed?: boolean }) => void
  readonly #jobs?: { scheduler: SubappJobScheduler; canEnqueue: (installationId: string) => Promise<boolean>; canDeliver?: (installationId: string) => Promise<boolean> }
  readonly #onJobRequest?: (jobId: string, occurrenceId: string) => () => void
  readonly #confirmNetwork?: NetworkConfirmation
  readonly #networkConfirmations = new Set<string>()
  readonly #outboxRunning = new Map<string, Promise<void>>()
  #outboxTimer: ReturnType<typeof setInterval> | undefined
  #closing = false

  constructor(dataRoot: string, workspace: { id: string; root: string }, aiRun?: (input: { installation: SubappInstallation; sessionName: string; profile: SubappAiProfile; prompt: string; signal?: AbortSignal; jobId?: string; occurrenceId?: string }) => Promise<{ output: string; textOutput?: string; chargedTokens: number }>, charge?: (input: { installationId: string; jobId?: string; occurrenceId?: string; resource: SubappJobResource; amount: number; consumed?: boolean }) => void, jobs?: { scheduler: SubappJobScheduler; canEnqueue: (installationId: string) => Promise<boolean>; canDeliver?: (installationId: string) => Promise<boolean> }, onJobRequest?: (jobId: string, occurrenceId: string) => () => void, confirmNetwork?: NetworkConfirmation) {
    this.#dataRoot = dataRoot
    this.#workspace = { id: workspace.id, root: path.resolve(workspace.root) }
    this.#auditFile = path.join(path.resolve(dataRoot), "subapps", "audit", "sdk.jsonl")
    this.#aiRun = aiRun
    this.#charge = charge
    this.#jobs = jobs
    this.#onJobRequest = onJobRequest
    this.#confirmNetwork = confirmNetwork
  }

  async dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; uiStorageWritesAllowed?: boolean; jobId?: string; occurrenceId?: string; signal?: AbortSignal }): Promise<unknown> {
    const installationId = input.installation.installationId
    const active = this.#requests.get(installationId) ?? 0
    if (active >= maxRequestsPerInstallation) {
      await this.#audit(input, "denied", "resource_quota_exceeded")
      throw new SubappResourceQuotaError("当前应用的并发 SDK 请求已达到上限。")
    }
    this.#requests.set(installationId, active + 1)
    const finishJobRequest = input.jobId === undefined ? undefined : this.#onJobRequest?.(input.jobId, input.occurrenceId ?? input.jobId)
    try {
      const result = await this.#dispatch(input)
      await this.#audit(input, "allowed")
      return result
    } catch (error) {
      const denied = error instanceof SubappPackageError || error instanceof StorageDeniedError || error instanceof StorageQuotaError || error instanceof SubappResourceQuotaError
      const code = error instanceof StorageDeniedError || error instanceof StorageQuotaError || error instanceof SubappResourceQuotaError ? error.code : undefined
      await this.#audit(input, denied ? "denied" : "failed", code)
      throw error
    } finally {
      const remaining = (this.#requests.get(installationId) ?? 1) - 1
      if (remaining === 0) this.#requests.delete(installationId)
      else this.#requests.set(installationId, remaining)
      try { finishJobRequest?.() } catch (error) { console.error("[subapp] Job 资源账本清理失败", error) }
    }
  }

  async #dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; uiStorageWritesAllowed?: boolean; jobId?: string; occurrenceId?: string; signal?: AbortSignal }): Promise<unknown> {
    input.signal?.throwIfAborted()
    const { installation, request } = input
    if (request.operation === "jobs.enqueue" || request.operation === "jobs.schedule" || request.operation === "jobs.scheduleRecurring" || request.operation === "jobs.emitEvent" || request.operation === "jobs.get" || request.operation === "jobs.list" || request.operation === "jobs.cancel" || request.operation === "jobs.delete") {
      // Service Job 不能等待自身取消，调用入口限定为本地 UI。
      if (input.source !== "ui") throw new SubappPackageError("Job 管理仅允许本地 Subapp UI 请求。")
      if (!installation.grant.capabilities.includes("jobs.manage")) throw new SubappPackageError("用户未授予 jobs.manage capability。")
      if (this.#jobs === undefined) throw new SubappPackageError("Host 未配置 Subapp Job Scheduler。")
      const { scheduler, canEnqueue } = this.#jobs
      if (request.operation === "jobs.emitEvent") {
        const name = request.payload["name"]
        const eventId = request.payload["eventId"]
        const data = request.payload["data"]
        if (typeof name !== "string" || typeof eventId !== "string" || eventId.length === 0 || Buffer.byteLength(eventId, "utf8") > 128 || typeof data !== "object" || data === null || Array.isArray(data)) throw new SubappPackageError("任务事件参数无效。")
        const event = this.#jobEvents.get(installation.installationId)?.find(item => item.name === name)
        if (event === undefined || !isServiceJson(data) || !matchesServiceSchema(data, event.inputSchema)) throw new SubappPackageError("任务事件未声明或输入不符合 schema。")
        if (!await canEnqueue(installation.installationId)) throw new SubappPackageError("仅 ready 的 Subapp 可以发布任务事件。")
        input.signal?.throwIfAborted()
        const idempotencyKey = createHash("sha256").update(JSON.stringify([name, eventId])).digest("hex")
        const job = await scheduler.enqueue({ installationId: installation.installationId, trigger: "event", origin: "subapp", input: { event: { name, eventId, data } }, idempotencyKey, idempotencyNamespace: "event" })
        return { jobId: job.jobId }
      }
      if (request.operation === "jobs.enqueue" || request.operation === "jobs.schedule" || request.operation === "jobs.scheduleRecurring") {
        const value = request.payload["input"]
        if (typeof value !== "object" || value === null || Array.isArray(value) || !isServiceJson(value)) throw new SubappPackageError("Job 输入必须是 64 KiB 以内的 JSON 对象。")
        const scheduledAt = request.operation === "jobs.enqueue" ? undefined : request.payload["scheduledAt"]
        if (request.operation !== "jobs.enqueue" && (typeof scheduledAt !== "number" || !Number.isSafeInteger(scheduledAt) || scheduledAt < 0))
          throw new SubappPackageError("Job 计划时间必须在未来一年内，以 Unix 毫秒表示。")
        const repeatEveryMs = request.operation === "jobs.scheduleRecurring" ? request.payload["repeatEveryMs"] : undefined
        if (request.operation === "jobs.scheduleRecurring" && (typeof repeatEveryMs !== "number" || !Number.isSafeInteger(repeatEveryMs) || repeatEveryMs < 60_000 || repeatEveryMs > 30 * 24 * 60 * 60 * 1_000)) throw new SubappPackageError("Job 周期间隔必须为 1 分钟至 30 天的整数毫秒。")
        const idempotencyKey = request.payload["idempotencyKey"]
        if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || Buffer.byteLength(idempotencyKey, "utf8") > 128)) throw new SubappPackageError("Job 幂等键必须是 1–128 字节的字符串。")
        if (!await canEnqueue(installation.installationId)) throw new SubappPackageError("仅 ready 的 Subapp 可以创建后台 Job。")
        input.signal?.throwIfAborted()
        const job = await scheduler.enqueue({ installationId: installation.installationId, trigger: request.operation === "jobs.enqueue" ? "manual" : "schedule", origin: "subapp", input: value as Record<string, unknown>, ...(typeof scheduledAt === "number" ? { scheduledAt } : {}), ...(typeof repeatEveryMs === "number" ? { repeatEveryMs } : {}), ...(typeof idempotencyKey === "string" ? { idempotencyKey } : {}) })
        return { jobId: job.jobId }
      }
      if (request.operation === "jobs.list") {
        const jobs = await scheduler.list({ installationId: installation.installationId, origin: "subapp", activeFirst: true, limit: 50 })
        input.signal?.throwIfAborted()
        return jobs.map(jobStatus)
      }
      const jobId = request.payload["jobId"]
      if (typeof jobId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(jobId)) throw new SubappPackageError("Job 不存在。")
      const job = await scheduler.get(jobId)
      if (job === undefined || job.installationId !== installation.installationId || job.origin !== "subapp") throw new SubappPackageError("Job 不存在。")
      input.signal?.throwIfAborted()
      if (request.operation === "jobs.delete") { await scheduler.deleteCompleted({ jobId, installationId: installation.installationId }); return undefined }
      if (request.operation === "jobs.cancel") { await scheduler.cancel(jobId); return undefined }
      return jobStatus(job)
    }
    if (request.operation === "ai.run") {
      if (input.source !== "service") throw new SubappPackageError("AI run 仅允许 Subapp Service Runtime 请求。")
      if (!installation.grant.capabilities.includes("ai.run")) throw new SubappPackageError("用户未授予 ai.run capability。")
      const sessionName = request.payload["sessionName"]
      const profile = request.payload["profile"]
      const prompt = request.payload["prompt"]
      if (typeof sessionName !== "string" || typeof profile !== "string" || typeof prompt !== "string" || !isAiProfile(profile)) throw new SubappPackageError("AI run 参数无效。")
      const outputSchema = request.payload["outputSchema"]
      const validateOutput = Object.hasOwn(request.payload, "outputSchema")
      if (validateOutput) {
        if (!isServiceJson(outputSchema)) throw new SubappPackageError("AI 输出 schema 必须是有限大小和深度的 JSON。")
        try { validateJsonSchema(outputSchema) } catch { throw new SubappPackageError("AI 输出 schema 无效或包含不支持的约束。") }
      }
      if (this.#aiRun === undefined) throw new SubappPackageError("Host 未配置 Subapp AI runner。")
      this.#charge?.({ installationId: installation.installationId, jobId: input.jobId, occurrenceId: input.occurrenceId, resource: "aiTokens", amount: 0 })
      const result = await this.#aiRun({ installation, sessionName, profile: profile as SubappAiProfile, prompt, signal: input.signal, jobId: input.jobId, occurrenceId: input.occurrenceId })
      this.#charge?.({ installationId: installation.installationId, jobId: input.jobId, occurrenceId: input.occurrenceId, resource: "aiTokens", amount: result.chargedTokens, consumed: true })
      input.signal?.throwIfAborted()
      if (validateOutput) {
        const output = result.textOutput ?? result.output
        if (Buffer.byteLength(output, "utf8") > 64 * 1024) throw new SubappPackageError("AI 输出超过 64 KiB 限制。")
        let value: unknown
        try { value = JSON.parse(output) } catch { throw new SubappPackageError("AI 输出不是有效 JSON。") }
        if (!isServiceJson(value) || !matchesServiceSchema(value, outputSchema as Record<string, unknown>)) throw new SubappPackageError("AI 输出不符合声明的 schema。")
        return { output }
      }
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
      if (!/^[!#$%&'*+.^_`|~0-9A-Z-]{1,64}$/.test(normalizedMethod)) throw new SubappPackageError("网络请求 method 格式无效。")
      if (scope === undefined || !scope.scopes.includes(`host:${url.hostname.toLowerCase()}`) || !scope.scopes.includes(`method:${normalizedMethod}`))
        throw new SubappPackageError("网络 host 或 method 不在最终 grant scope 中。")
      const installationId = installation.installationId
      this.#charge?.({ installationId, jobId: input.jobId, occurrenceId: input.occurrenceId, resource: "networkBytes", amount: 0 })
      const active = this.#networkRequests.get(installationId) ?? 0
      if (active >= maxNetworkRequestsPerInstallation) throw new SubappPackageError("当前应用的并发网络请求已达到上限。")
      this.#networkRequests.set(installationId, active + 1)
      try {
        if (normalizedMethod !== "GET" && normalizedMethod !== "HEAD") {
          // 确认针对当前一次请求，不生成可复用的授权凭据。
          const confirmNetwork = this.#confirmNetwork
          if (confirmNetwork === undefined || this.#networkConfirmations.size > 0 || url.href.length > 2_048) throw new SubappPackageError("网络写操作无法获得逐次确认。")
          this.#networkConfirmations.add(installationId)
          let confirmed = false
          let approval: NetworkApproval | undefined
          const timeout = AbortSignal.timeout(20_000)
          const signal = input.signal === undefined ? timeout : AbortSignal.any([timeout, input.signal])
          try {
            signal.throwIfAborted()
            approval = await waitUnlessAborted(() => confirmNetwork({ installation, url, method: normalizedMethod, source: input.source, jobId: input.jobId, signal }), signal)
            confirmed = approval !== undefined && !signal.aborted
          } catch { confirmed = false }
          finally { this.#networkConfirmations.delete(installationId) }
          await this.#auditNetworkConfirmation(input, normalizedMethod, confirmed)
          if (!confirmed || approval === undefined) throw new SubappPackageError("网络写操作未获用户确认或已取消。")
          if (await waitUnlessAborted(() => approval.revalidate(), signal) !== true || !approval.stillValid()) throw new SubappPackageError("网络写操作未获用户确认或已取消。")
          input.signal?.throwIfAborted()
        }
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
        const bytes = await readNetworkBody(response, amount => this.#charge?.({ installationId, jobId: input.jobId, occurrenceId: input.occurrenceId, resource: "networkBytes", amount, consumed: true }))
        return { status: response.status, body: new TextDecoder().decode(bytes) }
      } finally {
        const remaining = (this.#networkRequests.get(installationId) ?? 1) - 1
        if (remaining === 0) this.#networkRequests.delete(installationId)
        else this.#networkRequests.set(installationId, remaining)
      }
    }
    if (request.operation === "workspace.read" || request.operation === "workspace.list") {
      const scope = installation.grant.scopedCapabilities.find(capability => capability.name === "workspace.read")
      if (!installation.grant.capabilities.includes("workspace.read") || scope === undefined || !scope.scopes.includes(`workspace:${this.#workspace.id}`))
        throw new SubappPackageError("用户未授予当前工作区的 workspace.read capability。")
      const requestedPath = request.payload["path"]
      if (typeof requestedPath !== "string") throw new SubappPackageError("workspace path 必须是相对字符串。")
      const target = await this.#workspacePath(requestedPath, scope.scopes)
      if (request.operation === "workspace.read") return await readWorkspaceFile(target, input.signal)
      return await listWorkspaceDirectory(target, input.signal)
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
    // 打开 Storage Broker 会创建数据目录和数据库，必须先拒绝未授权或未知操作。
    const storageCapability = request.operation === "storage.kv.get" || request.operation === "storage.kv.set" || request.operation === "storage.kv.delete" ? "storage.kv"
      : request.operation === "storage.blobs.put" || request.operation === "storage.blobs.get" || request.operation === "storage.blobs.delete" ? "storage.blobs"
        : request.operation === "storage.transaction" || request.operation === "storage.transactionAndEmit" || request.operation === "storage.transaction.callback.version" || request.operation === "storage.transaction.callback.commit" || request.operation === "storage.transaction.callback.commitAndEmit" || request.operation === "storage.transaction.callback.query" || request.operation === "storage.records.get" || request.operation === "storage.records.put" || request.operation === "storage.records.list" || request.operation === "storage.records.query" || request.operation === "storage.records.batch" || request.operation === "storage.records.conditionalBatch" || request.operation === "storage.records.transaction" || request.operation === "storage.records.transactionAndEmit" ? "storage.records"
          : undefined
    if (storageCapability === undefined) throw new SubappPackageError("该 Subapp SDK capability 尚未启用。")
    if (!installation.grant.capabilities.includes(storageCapability)) throw new SubappPackageError(`用户未授予 ${storageCapability} capability。`)
    if (request.operation === "storage.transaction" || request.operation === "storage.transactionAndEmit" || request.operation === "storage.transaction.callback.version" || request.operation === "storage.transaction.callback.commit" || request.operation === "storage.transaction.callback.commitAndEmit" || request.operation === "storage.transaction.callback.query") {
      if (input.source !== "service") throw new SubappPackageError("混合存储事务仅允许 Service 调用。")
      if (!installation.grant.capabilities.includes("storage.kv")) throw new SubappPackageError("用户未授予 storage.kv capability。")
    }
    if (input.source === "ui" && input.uiStorageWritesAllowed !== true && ["storage.kv.set", "storage.kv.delete", "storage.records.put", "storage.records.batch", "storage.records.conditionalBatch", "storage.records.transaction", "storage.records.transactionAndEmit", "storage.blobs.put", "storage.blobs.delete"].includes(request.operation))
      throw new SubappPackageError("当前应用只允许 Service 写入存储。")
    if (request.operation === "storage.records.transactionAndEmit" || request.operation === "storage.transactionAndEmit" || request.operation === "storage.transaction.callback.commitAndEmit") {
      if (input.source !== "service" || !installation.grant.capabilities.includes("jobs.manage")) throw new SubappPackageError("事务事件仅允许获 jobs.manage 授权的 Service 发布。")
      if (this.#jobs?.canDeliver === undefined || !await this.#jobs.canDeliver(installation.installationId)) throw new SubappPackageError("仅 ready 且获授权的 Subapp 可以发布事务事件。")
      const value = request.payload["event"]
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SubappPackageError("事务事件参数无效。")
      const event = value as Record<string, unknown>
      if (Object.keys(event).some(key => !["name", "eventId", "data"].includes(key)) || typeof event["name"] !== "string" || typeof event["eventId"] !== "string" || event["eventId"].length === 0 || Buffer.byteLength(event["eventId"], "utf8") > 128 || typeof event["data"] !== "object" || event["data"] === null || Array.isArray(event["data"]) || !this.#matchesEvent(installation.installationId, event)) throw new SubappPackageError("事务事件未声明或输入不符合 schema。")
      if (!isServiceJson({ event })) throw new SubappPackageError("事务事件输入超过任务大小限制。")
      const storage = await this.#storageFor(installation.installationId)
      input.signal?.throwIfAborted()
      const result = request.operation === "storage.transaction.callback.commitAndEmit"
        ? storage.transactionStorageAtRevisionAndEmit({ installationId: installation.installationId }, request.payload["revision"], request.payload["actions"], event as unknown as SubappTransactionalEvent)
        : request.operation === "storage.transactionAndEmit"
        ? storage.transactionStorageAndEmit({ installationId: installation.installationId }, request.payload["conditions"], request.payload["actions"], event as unknown as SubappTransactionalEvent)
        : storage.transactionRecordsAndEmit({ installationId: installation.installationId }, request.payload["conditions"], request.payload["actions"], event as unknown as SubappTransactionalEvent)
      if (result.ok) this.kickOutbox(installation.installationId)
      return result
    }
    const storage = await this.#storageFor(installation.installationId)
    input.signal?.throwIfAborted()
    if (request.operation === "storage.kv.get" || request.operation === "storage.kv.set" || request.operation === "storage.kv.delete") {
      const key = request.payload["key"]
      if (typeof key !== "string") throw new SubappPackageError("storage key 必须是字符串。")
      if (request.operation === "storage.kv.get") return storage.getKv({ installationId: installation.installationId }, "installation", key)
      if (request.operation === "storage.kv.delete") return storage.deleteKv({ installationId: installation.installationId }, "installation", key)
      const value = request.payload["value"]
      if (!isJsonValue(value)) throw new SubappPackageError("storage value 必须是 JSON 值。")
      storage.setKv({ installationId: installation.installationId }, "installation", key, value)
      return undefined
    }
    if (request.operation === "storage.blobs.put" || request.operation === "storage.blobs.get" || request.operation === "storage.blobs.delete") {
      if (request.operation === "storage.blobs.put") {
        const bytes = request.payload["bytes"]
        if (!(bytes instanceof Uint8Array)) throw new SubappPackageError("blob bytes 必须是 Uint8Array。")
        this.#charge?.({ installationId: installation.installationId, jobId: input.jobId, occurrenceId: input.occurrenceId, resource: "blobBytes", amount: bytes.byteLength })
        return await storage.putBlob({ installationId: installation.installationId }, "installation", bytes)
      }
      const id = request.payload["id"]
      if (typeof id !== "string") throw new SubappPackageError("blob id 必须是字符串。")
      if (request.operation === "storage.blobs.get") return await storage.getBlob({ installationId: installation.installationId }, "installation", id)
      return await storage.deleteBlob({ installationId: installation.installationId }, "installation", id)
    }
    if (request.operation === "storage.records.batch") {
      storage.batchRecords({ installationId: installation.installationId }, "installation", request.payload["operations"])
      return undefined
    }
    if (request.operation === "storage.records.conditionalBatch")
      return storage.conditionalBatchRecords({ installationId: installation.installationId }, "installation", request.payload["conditions"], request.payload["operations"])
    if (request.operation === "storage.records.transaction")
      return storage.transactionRecords({ installationId: installation.installationId }, "installation", request.payload["conditions"], request.payload["actions"])
    if (request.operation === "storage.transaction")
      return storage.transactionStorage({ installationId: installation.installationId }, request.payload["conditions"], request.payload["actions"])
    if (request.operation === "storage.transaction.callback.version")
      return storage.storageRevision({ installationId: installation.installationId })
    if (request.operation === "storage.transaction.callback.commit")
      return storage.transactionStorageAtRevision({ installationId: installation.installationId }, request.payload["revision"], request.payload["actions"])
    if (request.operation === "storage.transaction.callback.query")
      return storage.queryStorageAtRevision({ installationId: installation.installationId }, request.payload["revision"], request.payload["actions"], request.payload["collection"], request.payload["options"])
    if (request.operation === "storage.records.get" || request.operation === "storage.records.put" || request.operation === "storage.records.list" || request.operation === "storage.records.query") {
      const collection = request.payload["collection"]
      if (typeof collection !== "string") throw new SubappPackageError("storage collection 必须是字符串。")
      if (request.operation === "storage.records.list") return storage.listRecords({ installationId: installation.installationId }, "installation", collection)
      if (request.operation === "storage.records.query") return storage.queryRecords({ installationId: installation.installationId }, "installation", collection, request.payload["options"])
      const key = request.payload["key"]
      if (request.operation === "storage.records.get") {
        if (typeof key !== "string") throw new SubappPackageError("record key 无效。")
        return storage.getRecord({ installationId: installation.installationId }, "installation", collection, key)
      }
      const value = request.payload["value"]
      if (typeof key !== "string" || !isJsonValue(value)) throw new SubappPackageError("record key 与 value 无效。")
      storage.putRecord({ installationId: installation.installationId }, "installation", collection, key, value)
      return undefined
    }
    throw new SubappPackageError("该 Subapp SDK capability 尚未启用。")
  }

  async close(): Promise<void> {
    this.#closing = true
    if (this.#outboxTimer !== undefined) clearInterval(this.#outboxTimer)
    await Promise.allSettled([...this.#outboxRunning.values()])
    await Promise.all([...this.#storage.values()].map(async opening => await (await opening).close()))
    this.#storage.clear()
  }

  async configureRecordModels(installationId: string, models: readonly SubappRecordModel[]): Promise<void> {
    const existing = this.#storage.get(installationId)
    if (models.length === 0 && existing === undefined) return
    const storage = existing === undefined ? await this.#storageFor(installationId) : await existing
    storage.configureModels(models)
  }

  configureJobEvents(installationId: string, events: readonly SubappJobEvent[]): void {
    this.#jobEvents.set(installationId, events)
    if (this.#outboxTimer === undefined && this.#jobs?.canDeliver !== undefined) {
      this.#outboxTimer = setInterval(() => { for (const id of this.#jobEvents.keys()) this.kickOutbox(id) }, 10_000)
      this.#outboxTimer.unref()
    }
  }

  #matchesEvent(installationId: string, event: Record<string, unknown>): boolean {
    const declaration = this.#jobEvents.get(installationId)?.find(item => item.name === event["name"])
    return declaration !== undefined && isServiceJson(event["data"]) && matchesServiceSchema(event["data"], declaration.inputSchema)
  }

  canRunTransactionalEvent(installationId: string, job: SubappJob): boolean {
    const event = job.input["event"]
    return typeof event === "object" && event !== null && !Array.isArray(event) && this.#matchesEvent(installationId, event as Record<string, unknown>)
  }

  async canDeleteJob(job: SubappJob): Promise<boolean> {
    if (job.idempotencyNamespace !== "outbox") return true
    return !(await this.#storageFor(job.installationId)).hasPendingEvent(job.jobId)
  }

  kickOutbox(installationId: string): void {
    if (this.#closing || this.#outboxRunning.has(installationId) || this.#jobs?.canDeliver === undefined || !this.#jobEvents.has(installationId)) return
    const jobs = this.#jobs
    const operation = (async () => {
      if (!await jobs.canDeliver!(installationId) || this.#closing || !this.#jobEvents.has(installationId)) return
      const storage = await this.#storageFor(installationId)
      for (const { jobId, ...event } of storage.pendingEvents()) {
        if (this.#closing || !this.#jobEvents.has(installationId) || !await jobs.canDeliver!(installationId)) break
        if (!this.#matchesEvent(installationId, event)) continue
        try {
          await jobs.scheduler.enqueue({ installationId, trigger: "event", origin: "subapp", input: { event }, idempotencyKey: jobId, idempotencyNamespace: "outbox", jobId, onAccepted: () => storage.markEventDelivered(jobId) })
        } catch (error) {
          // 队列或任务历史已满时，逐条重试只会重复扫描相同的调度器文件。
          console.error("[subapp] 事务事件投递等待重试", error)
          break
        }
      }
    })().catch(error => console.error("[subapp] 事务事件读取失败", error))
    this.#outboxRunning.set(installationId, operation)
    void operation.finally(() => { if (this.#outboxRunning.get(installationId) === operation) this.#outboxRunning.delete(installationId) })
  }

  /** 等待当前待投递批次，返回仍未投递的事件数量；调用者须另行等待任务执行。 */
  async flushPendingEvents(installationId: string): Promise<number> {
    if (this.#closing) throw new SubappPackageError("SDK 正在关闭。")
    this.kickOutbox(installationId)
    await this.#outboxRunning.get(installationId)
    if (this.#closing) throw new SubappPackageError("SDK 正在关闭。")
    const storage = await this.#storageFor(installationId)
    if (this.#closing) throw new SubappPackageError("SDK 正在关闭。")
    return storage.pendingEvents().length
  }

  async closeInstallation(installationId: string): Promise<void> {
    this.#jobEvents.delete(installationId)
    await this.#outboxRunning.get(installationId)
    const opening = this.#storage.get(installationId)
    if (opening === undefined) return
    this.#storage.delete(installationId)
    await (await opening).close()
  }

  async #audit(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest }, outcome: "allowed" | "denied" | "failed", code?: string): Promise<void> {
    try {
      await mkdir(path.dirname(this.#auditFile), { recursive: true })
      // 只记录 operation 与 payload 的键名，避免把文件内容、Blob、URL query 或密钥写入审计日志。
      const event = { at: Date.now(), installationId: input.installation.installationId, source: input.source, operation: input.request.operation, payloadKeys: Object.keys(input.request.payload).sort(), outcome, ...(code === undefined ? {} : { code }) }
      await appendFile(this.#auditFile, `${JSON.stringify(event)}\n`, "utf8")
    } catch (error) {
      // 操作可能已经产生副作用；审计失败不能覆盖其结果或原始错误。
      console.error("[subapp] SDK 审计记录写入失败", error)
    }
  }

  /** 确认审计先于副作用持久化；不可记录时拒绝发送请求。 */
  async #auditNetworkConfirmation(input: { installation: SubappInstallation; source: "ui" | "service"; jobId?: string }, method: string, confirmed: boolean): Promise<void> {
    try {
      await mkdir(path.dirname(this.#auditFile), { recursive: true })
      const event = { at: Date.now(), installationId: input.installation.installationId, source: input.source, operation: "network.confirmation", method, outcome: confirmed ? "allowed" : "denied", ...(input.jobId === undefined ? {} : { jobId: input.jobId }) }
      await appendFile(this.#auditFile, `${JSON.stringify(event)}\n`, "utf8")
    } catch { throw new SubappPackageError("无法记录网络操作确认，已拒绝请求。") }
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
    if (existing !== undefined) return await existing
    // 开始打开时即缓存 Promise，避免并发请求各自建立连接和独立配额账本。
    const opening = StorageBroker.open({ dataRoot: `${this.#dataRoot}/subapps`, installationId })
    this.#storage.set(installationId, opening)
    try { return await opening }
    catch (error) {
      if (this.#storage.get(installationId) === opening) this.#storage.delete(installationId)
      throw error
    }
  }
}

const waitUnlessAborted = async <T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
  if (signal.aborted) return undefined
  let cancel!: () => void
  const aborted = new Promise<undefined>(resolve => { cancel = () => resolve(undefined) })
  signal.addEventListener("abort", cancel, { once: true })
  try {
    if (signal.aborted) return undefined
    return await Promise.race([work(), aborted])
  }
  finally { signal.removeEventListener("abort", cancel) }
}

const readWorkspaceFile = async (target: string, signal?: AbortSignal): Promise<string> => {
  signal?.throwIfAborted()
  const before = await lstat(target)
  if (!before.isFile()) throw new SubappPackageError("工作区读取只支持普通文件。")
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await file.stat()
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new SubappPackageError("工作区文件在读取时发生变化。")
    if (opened.size > maxWorkspaceFileBytes) throw new SubappPackageError("工作区文件超过 1 MiB 限制。")
    const contents = Buffer.alloc(Math.min(opened.size + 1, maxWorkspaceFileBytes + 1))
    let offset = 0
    while (offset < contents.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(contents, offset, contents.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    signal?.throwIfAborted()
    if (offset > maxWorkspaceFileBytes) throw new SubappPackageError("工作区文件超过 1 MiB 限制。")
    const after = await file.stat()
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || offset !== opened.size)
      throw new SubappPackageError("工作区文件在读取时发生变化。")
    return contents.toString("utf8", 0, offset)
  } finally { await file.close() }
}

const listWorkspaceDirectory = async (target: string, signal?: AbortSignal): Promise<string[]> => {
  signal?.throwIfAborted()
  const directory = await opendir(target)
  const entries: string[] = []
  for await (const entry of directory) {
    signal?.throwIfAborted()
    if (entries.length >= maxWorkspaceEntries) throw new SubappPackageError("工作区目录超过 5000 项限制。")
    entries.push(entry.name)
  }
  signal?.throwIfAborted()
  return entries
}

const jobStatus = (job: SubappJob): SubappJobStatus => ({
  jobId: job.jobId, state: job.state, createdAt: job.createdAt, updatedAt: job.updatedAt, attempt: job.attempt,
  ...(job.scheduledAt === undefined ? {} : { scheduledAt: job.scheduledAt }),
  ...(job.recurrence === undefined ? {} : { repeatEveryMs: job.recurrence.everyMs }),
  ...(job.lastSucceededAt === undefined ? {} : { lastSucceededAt: job.lastSucceededAt }),
  ...(job.progress === undefined ? {} : { progress: job.progress }),
  ...(job.error === undefined ? {} : { error: { code: job.error.code } }),
})

const readNetworkBody = async (response: Response, charge: (amount: number) => void): Promise<Uint8Array> => {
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
      charge(part.value.byteLength)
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
