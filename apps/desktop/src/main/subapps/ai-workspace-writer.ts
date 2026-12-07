import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappInstallation } from "@pi/shared-types"
import { SubappPackageError } from "./package-store.ts"

type Approval = { revalidate: () => Promise<boolean>; stillValid: () => boolean }
type Confirm = (input: { installation: SubappInstallation; relativePath: string; content: string; contentHash: string; expected?: string; expectedHash?: string; signal: AbortSignal }) => Promise<Approval | undefined>

/** AI 仅能逐次确认后创建新文件；无安全 helper 的平台失败关闭。 */
export class SubappAiWorkspaceWriter {
  readonly #root: string
  readonly #workspaceId: string
  readonly #dataRoot: string
  readonly #helper: string
  readonly #replaceHelper: string
  readonly #confirm: Confirm
  #confirming = false

  constructor(input: { workspaceRoot: string; workspaceId: string; dataRoot: string; buildWorker: string; confirm: Confirm }) {
    this.#root = path.resolve(input.workspaceRoot)
    this.#workspaceId = input.workspaceId
    this.#dataRoot = path.resolve(input.dataRoot)
    this.#helper = path.join(path.dirname(input.buildWorker), "subapp-create-file").replace(/\.asar\//, ".asar.unpacked/")
    this.#replaceHelper = path.join(path.dirname(input.buildWorker), "subapp-replace-file").replace(/\.asar\//, ".asar.unpacked/")
    this.#confirm = input.confirm
  }

  async replace(input: { installation: SubappInstallation; relativePath: string; expected: string; content: string; signal: AbortSignal }): Promise<void> {
    if (process.platform !== "darwin") throw new SubappPackageError("当前平台未启用 AI 工作区写入沙箱。")
    const scopes = ["workspace.read", "workspace.write"].map(name => {
      const scope = input.installation.grant.scopedCapabilities.find(capability => capability.name === name)
      if (!input.installation.grant.capabilities.includes(name as "workspace.read" | "workspace.write") || scope === undefined || !scope.scopes.includes(`workspace:${this.#workspaceId}`)) throw new SubappPackageError("文件替换需要当前工作区的读取和写入授权。")
      return scope.scopes
    })
    for (const value of [input.expected, input.content]) {
      if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 4_096 || containsUnsafeCharacters(value, true)) throw new SubappPackageError("文件内容超过 4 KiB 或包含不支持的控制字符。")
    }
    const parent = await this.#parent(input.relativePath, scopes[0]!)
    if (await this.#parent(input.relativePath, scopes[1]!) !== parent) throw new SubappPackageError("文件不在获授权范围内。")
    if (this.#confirming) throw new SubappPackageError("已有文件操作等待确认。")
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)])
    this.#confirming = true
    let approval: Approval | undefined
    try {
      signal.throwIfAborted()
      approval = await unlessAborted(() => this.#confirm({ installation: input.installation, relativePath: input.relativePath, expected: input.expected, expectedHash: createHash("sha256").update(input.expected).digest("hex"), content: input.content, contentHash: createHash("sha256").update(input.content).digest("hex"), signal }), signal)
    } catch { approval = undefined }
    finally { this.#confirming = false }
    await this.#audit(input.installation.installationId, approval !== undefined && !signal.aborted, "replace")
    if (approval === undefined || signal.aborted) throw new SubappPackageError("文件替换未获确认或已取消。")
    let job: string | undefined
    let outcome = "failed"
    try {
      const helper = await realpath(this.#replaceHelper).catch(() => { throw new SubappPackageError("缺少 AI 文件替换程序，请重新构建应用。") })
      const jobsRoot = path.join(this.#dataRoot, "subapps", "ai-file-jobs")
      await mkdir(jobsRoot, { recursive: true, mode: 0o700 })
      job = await mkdtemp(path.join(jobsRoot, "job-"))
      const file = path.join(parent, path.basename(input.relativePath))
      const temporary = path.join(parent, `.pi-subapp-${randomUUID()}.tmp`)
      const profile = path.join(job, "sandbox.sb")
      await writeFile(profile, `(version 1)\n(allow default)\n(deny network*)\n(deny file-read-data)\n(allow file-read-data (literal (param "TARGET")) (literal (param "TEMP")) (literal (param "HELPER")) (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))\n(deny file-write*)\n(allow file-write* (literal (param "TARGET")) (literal (param "TEMP")))\n(deny process-fork)\n(deny process-exec)\n(allow process-exec (literal (param "HELPER")))\n`, { mode: 0o600 })
      if (await unlessAborted(() => approval.revalidate(), signal) !== true || await this.#parent(input.relativePath, scopes[0]!) !== parent || await this.#parent(input.relativePath, scopes[1]!) !== parent || !approval.stillValid() || signal.aborted) throw new SubappPackageError("文件替换授权或目录状态已变化。")
      const expected = Buffer.from(input.expected, "utf8")
      const content = Buffer.from(input.content, "utf8")
      const header = Buffer.alloc(8)
      header.writeUInt32BE(expected.length, 0)
      header.writeUInt32BE(content.length, 4)
      await this.#replaceFile({ helper, profile, parent, file, temporary, data: Buffer.concat([header, expected, content]), signal })
      outcome = "allowed"
    } finally {
      try { if (job !== undefined) await rm(job, { recursive: true, force: true }) }
      finally { try { await this.#auditOutcome(input.installation.installationId, outcome, "replace") } catch (error) { console.error("[subapp] 文件替换审计记录写入失败", error) } }
    }
  }

  async write(input: { installation: SubappInstallation; relativePath: string; content: string; signal: AbortSignal }): Promise<void> {
    if (process.platform !== "darwin") throw new SubappPackageError("当前平台未启用 AI 工作区写入沙箱。")
    if (!input.installation.grant.capabilities.includes("workspace.write")) throw new SubappPackageError("用户未授予 workspace.write。")
    const scope = input.installation.grant.scopedCapabilities.find(capability => capability.name === "workspace.write")
    if (scope === undefined || !scope.scopes.includes(`workspace:${this.#workspaceId}`)) throw new SubappPackageError("工作区写入范围未获授权。")
    if (typeof input.content !== "string" || Buffer.byteLength(input.content, "utf8") > 4_096 || containsUnsafeCharacters(input.content, true)) throw new SubappPackageError("文件内容超过 4 KiB 或包含不支持的控制字符。")
    const parent = await this.#parent(input.relativePath, scope.scopes)
    if (this.#confirming) throw new SubappPackageError("已有文件创建操作等待确认。")
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)])
    this.#confirming = true
    let approval: Approval | undefined
    try {
      signal.throwIfAborted()
      approval = await unlessAborted(() => this.#confirm({ installation: input.installation, relativePath: input.relativePath, content: input.content, contentHash: createHash("sha256").update(input.content).digest("hex"), signal }), signal)
    } catch { approval = undefined
    } finally { this.#confirming = false }
    await this.#audit(input.installation.installationId, approval !== undefined && !signal.aborted)
    if (approval === undefined || signal.aborted) throw new SubappPackageError("文件创建未获确认或已取消。")
    let job: string | undefined
    let outcome = "failed"
    try {
      const helper = await realpath(this.#helper).catch(() => { throw new SubappPackageError("缺少 AI 文件创建程序，请重新构建应用。") })
      const jobsRoot = path.join(this.#dataRoot, "subapps", "ai-file-jobs")
      await mkdir(jobsRoot, { recursive: true, mode: 0o700 })
      job = await mkdtemp(path.join(jobsRoot, "job-"))
      const file = path.join(parent, path.basename(input.relativePath))
      const profile = path.join(job, "sandbox.sb")
      await writeFile(profile, `(version 1)\n(allow default)\n(deny network*)\n(deny file-read-data)\n(allow file-read-data (literal (param "HELPER")) (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))\n(deny file-write*)\n(allow file-write* (literal (param "TARGET")))\n(deny process-fork)\n(deny process-exec)\n(allow process-exec (literal (param "HELPER")))\n`, { mode: 0o600 })
      if (await unlessAborted(() => approval.revalidate(), signal) !== true || await this.#parent(input.relativePath, scope.scopes) !== parent || !approval.stillValid() || signal.aborted) throw new SubappPackageError("文件创建授权或目录状态已变化。")
      await this.#createFile({ helper, profile, parent, file, content: input.content, signal })
      outcome = "allowed"
    } finally {
      try { if (job !== undefined) await rm(job, { recursive: true, force: true }) }
      finally { try { await this.#auditOutcome(input.installation.installationId, outcome) } catch (error) { console.error("[subapp] 文件创建审计记录写入失败", error) } }
    }
  }

  async #parent(relativePath: string, scopes: readonly string[]): Promise<string> {
    if (typeof relativePath !== "string" || relativePath.length === 0 || relativePath.length > 1_024 || path.isAbsolute(relativePath) || containsUnsafeCharacters(relativePath, false) || relativePath.split(/[\\/]/).some(part => part === "" || part === "." || part === "..") || relativePath.includes("\\")) throw new SubappPackageError("文件路径必须是工作区内的相对路径。")
    const target = path.resolve(this.#root, relativePath)
    const root = await realpath(this.#root)
    const parent = await realpath(path.dirname(target)).catch(() => { throw new SubappPackageError("目标目录不存在。") })
    const contains = (base: string, value: string): boolean => value === base || value.startsWith(`${base}${path.sep}`)
    if (!contains(root, parent)) throw new SubappPackageError("文件路径越过工作区。")
    const roots = scopes.filter(value => !value.startsWith("workspace:"))
    if (roots.length > 0) {
      const actualRoots = await Promise.all(roots.map(async value => await realpath(path.resolve(this.#root, value)).catch(() => undefined)))
      if (!actualRoots.some(value => value !== undefined && contains(root, value) && contains(value, parent))) throw new SubappPackageError("目标目录不在获授权范围内。")
    }
    return parent
  }

  async #audit(installationId: string, confirmed: boolean, operation = "create"): Promise<void> {
    try {
      const file = path.join(this.#dataRoot, "subapps", "audit", "sdk.jsonl")
      await mkdir(path.dirname(file), { recursive: true })
      await appendFile(file, `${JSON.stringify({ at: Date.now(), installationId, source: "agent", operation: `workspace.${operation}.confirmation`, outcome: confirmed ? "allowed" : "denied" })}\n`, "utf8")
    } catch { throw new SubappPackageError("无法记录文件创建确认，已拒绝请求。") }
  }

  async #auditOutcome(installationId: string, outcome: string, operation = "create"): Promise<void> {
    const file = path.join(this.#dataRoot, "subapps", "audit", "sdk.jsonl")
    await appendFile(file, `${JSON.stringify({ at: Date.now(), installationId, source: "agent", operation: `workspace.${operation}`, outcome })}\n`, "utf8")
  }

  async #replaceFile(input: { helper: string; profile: string; parent: string; file: string; temporary: string; data: Buffer; signal: AbortSignal }): Promise<void> {
    input.signal.throwIfAborted()
    const result = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-D", `TARGET=${input.file}`, "-D", `TEMP=${input.temporary}`, "-D", `HELPER=${input.helper}`, "-f", input.profile, input.helper, input.parent, path.basename(input.file), path.basename(input.temporary)], { cwd: input.parent, env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "ignore", "ignore"] })
      const abort = (): void => { child.kill("SIGKILL") }
      input.signal.addEventListener("abort", abort, { once: true })
      if (input.signal.aborted) abort()
      child.stdin.on("error", () => {})
      child.stdin.end(input.data)
      child.once("error", error => { input.signal.removeEventListener("abort", abort); reject(error) })
      child.once("close", code => { input.signal.removeEventListener("abort", abort); resolve(code) })
    }).catch(() => { throw new SubappPackageError("无法启动隔离文件替换程序。") })
    if (result !== 0 || input.signal.aborted) throw new SubappPackageError("文件替换失败或已取消，结果可能未知。")
  }

  async #createFile(input: { helper: string; profile: string; parent: string; file: string; content: string; signal: AbortSignal }): Promise<void> {
    input.signal.throwIfAborted()
    const result = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-D", `TARGET=${input.file}`, "-D", `HELPER=${input.helper}`, "-f", input.profile, input.helper, input.parent, path.basename(input.file)], { cwd: input.parent, env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "ignore", "ignore"] })
      const abort = (): void => { child.kill("SIGKILL") }
      input.signal.addEventListener("abort", abort, { once: true })
      if (input.signal.aborted) abort()
      child.stdin.on("error", () => {})
      child.stdin.end(input.content, "utf8")
      child.once("error", error => { input.signal.removeEventListener("abort", abort); reject(error) })
      child.once("close", code => { input.signal.removeEventListener("abort", abort); resolve(code) })
    }).catch(() => { throw new SubappPackageError("无法启动隔离文件创建程序。") })
    if (result !== 0 || input.signal.aborted) throw new SubappPackageError("文件创建失败或已取消；目标可能已创建但内容不完整。")
  }
}

const containsUnsafeCharacters = (value: string, multiline: boolean): boolean => [...value].some(character => {
  const code = character.codePointAt(0)!
  return (code < 32 && !(multiline && (code === 9 || code === 10 || code === 13))) || (code >= 127 && code <= 159) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
})

const unlessAborted = async <T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
  if (signal.aborted) return undefined
  let abort!: () => void
  const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined) })
  signal.addEventListener("abort", abort, { once: true })
  try { return signal.aborted ? undefined : await Promise.race([work(), cancelled]) }
  finally { signal.removeEventListener("abort", abort) }
}
