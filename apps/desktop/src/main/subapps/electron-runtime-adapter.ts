import path from "node:path"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"

import { ipcMain, nativeTheme, protocol, session, WebContentsView } from "electron"
import type { BrowserWindow, WebContents } from "electron"
import type { SubappCapabilityName, SubappInstallation, SubappPackageManifest, SubappSdkRequest, SubappServiceMethod } from "@pi/shared-types"
import type { SubappJobExecutor } from "./job-scheduler.ts"
import type { SubappToolRpc, SubappToolRpcResponse } from "./extension-proxy.ts"

import type { SubappRuntimeFactory, SubappRuntimeHandle } from "./runtime-manager.ts"
import { SubappPackageError } from "./package-store.ts"
import { isServiceJson, matchesServiceSchema } from "./service-schema.ts"
import { SubappSdkBrokerDispatcher } from "./sdk-dispatcher.ts"
import { StorageDeniedError, StorageQuotaError } from "./storage-broker.ts"
import { SubappResourceQuotaError } from "./job-resource-governor.ts"

const scheme = "pi-subapp"
const packageRoots = new Map<string, { directory: string; policy: string }>()
let protocolInstalled = false
let schemeRegistered = false
const sdkSenders = new Map<number, (request: SubappSdkRequest) => Promise<unknown>>()
const serviceSenders = new Map<string, WebContents>()
const serviceRestarters = new Map<number, () => Promise<void>>()
const uiServiceCancellers = new Map<number, (callId: string) => void>()
const pendingServiceCalls = new Map<string, { senderId: number; resolve: (value: { ok: boolean; value?: unknown }) => void }>()
const pendingToolCalls = new Map<string, { installationId: string; resolve: (response: SubappToolRpcResponse) => void }>()
const activeJobByInstallation = new Map<string, { jobId: string; occurrenceId: string; signal: AbortSignal }>()
const pendingJobs = new Map<string, { installationId: string; executionId: string; cancelled: boolean; finishCancellation: () => Promise<void>; resolve: () => void; reject: (error: Error) => void; reportProgress: (progress: { current: number; total?: number; message?: string }) => Promise<void> }>()
const toolTimeoutMs = 60_000
const jobCancellationGraceMs = 500
const installedProtocolSessions = new WeakSet<object>()
let diagnosticActive = false
let diagnosticRuns = 0

export type SubappRuntimeDiagnosticCase = { method: string; input: unknown; expected?: unknown }
export type SubappRuntimeDiagnosticNetworkFixture = { url: string; method: string; status: number; body: string }
export type SubappRuntimeDiagnosticResult = {
  startup: "loaded"
  consoleErrors: number
  consoleLocations: { source: string; line: number }[]
  deniedRequests: number
  storageMode: "denied" | "temporary"
  temporaryStorageCapabilities: SubappCapabilityName[]
  networkMode: "denied" | "fixtures"
  job?: { status: "passed" | "failed" | "skipped"; code?: string; progressCount?: number }
  cases: { method: string; status: "passed" | "failed" | "skipped"; code?: string }[]
}

const diagnosticStorageCapabilities: readonly SubappCapabilityName[] = ["storage.kv", "storage.records", "storage.blobs"]
const diagnosticStorageOperations = new Set([
  "storage.kv.get", "storage.kv.set", "storage.kv.delete", "storage.blobs.put", "storage.blobs.get", "storage.blobs.delete",
  "storage.records.get", "storage.records.put", "storage.records.list", "storage.records.query", "storage.records.batch", "storage.records.conditionalBatch", "storage.records.transaction",
  "storage.transaction", "storage.transaction.callback.version", "storage.transaction.callback.commit", "storage.transaction.callback.query",
])

/** 诊断 Session 不允许请求任何外部地址，也不能读取其他应用的 package。 */
const restrictDiagnosticSession = (target: Electron.Session, installationId: string): void => {
  target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  target.setPermissionCheckHandler(() => false)
  target.webRequest.onBeforeRequest((details, callback) => {
    try {
      const url = new URL(details.url)
      callback({ cancel: !(url.protocol === "data:" || url.protocol === "blob:" || (url.protocol === `${scheme}:` && url.hostname === installationId)) })
    } catch { callback({ cancel: true }) }
  })
}

/** 临时诊断仅使用独立空存储和显式模拟响应；不访问生产数据或外网。 */
export const runSubappRuntimeDiagnostic = async (input: { host: BrowserWindow; preload: string; manifest: SubappPackageManifest; directory: string; cases: readonly SubappRuntimeDiagnosticCase[]; temporaryStorage?: boolean; networkFixtures?: readonly SubappRuntimeDiagnosticNetworkFixture[]; jobInput?: Record<string, unknown> }): Promise<SubappRuntimeDiagnosticResult> => {
  if (input.manifest.externalUi !== undefined) throw new SubappPackageError("外部 UI 不支持离线运行诊断。")
  if (input.cases.length > 4 || input.cases.some(item => typeof item.method !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(item.method) || !isServiceJson(item.input) || (Object.hasOwn(item, "expected") && !isServiceJson(item.expected)))) throw new SubappPackageError("诊断用例必须包含最多四个有限大小的 JSON 输入与预期结果。")
  if (input.jobInput !== undefined && (typeof input.jobInput !== "object" || input.jobInput === null || Array.isArray(input.jobInput) || !isServiceJson(input.jobInput))) throw new SubappPackageError("诊断 Job 输入必须是有限大小的 JSON 对象。")
  const fixtures = new Map<string, { status: number; body: string; host: string; method: string }>()
  const networkScope = input.manifest.capabilities.find(capability => capability.name === "network.fetch")?.scopes ?? []
  if ((input.networkFixtures?.length ?? 0) > 4) throw new SubappPackageError("网络诊断最多提供四个模拟响应。")
  for (const fixture of input.networkFixtures ?? []) {
    if (typeof fixture.url !== "string" || fixture.url.length > 2_048 || typeof fixture.method !== "string" || typeof fixture.body !== "string" || Buffer.byteLength(fixture.body, "utf8") > 65_536 || !Number.isInteger(fixture.status) || fixture.status < 200 || fixture.status > 599 || (fixture.status >= 300 && fixture.status < 400)) throw new SubappPackageError("网络诊断模拟响应无效。")
    let url: URL
    try { url = new URL(fixture.url) } catch { throw new SubappPackageError("网络诊断地址无效。") }
    const method = fixture.method.toUpperCase()
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "" || !/^[!#$%&'*+.^_`|~0-9A-Z-]{1,64}$/.test(method) || !networkScope.includes(`host:${url.hostname.toLowerCase()}`) || !networkScope.includes(`method:${method}`)) throw new SubappPackageError("网络诊断地址和方法必须在 manifest scope 中。")
    url.hash = ""
    const key = `${method} ${url.href}`
    if (fixtures.has(key)) throw new SubappPackageError("网络诊断模拟响应不能重复。")
    fixtures.set(key, { status: fixture.status, body: fixture.body, host: url.hostname.toLowerCase(), method })
  }
  // Electron 内存 Session 不能显式销毁；限制总次数，避免不受控增长。
  if (diagnosticActive || diagnosticRuns >= 16) throw new SubappPackageError("当前进程的 Subapp 运行诊断正在使用或已达到次数上限。")
  diagnosticActive = true
  diagnosticRuns += 1
  const installationId = `diagnostic-${randomUUID()}`
  const now = Date.now()
  const capabilities = input.temporaryStorage === true ? diagnosticStorageCapabilities.filter(name => input.manifest.capabilities.some(capability => capability.name === name)) : []
  if (fixtures.size > 0) capabilities.push("network.fetch")
  if (input.jobInput !== undefined && input.manifest.capabilities.some(capability => capability.name === "jobs.manage")) capabilities.push("jobs.manage")
  const networkScopes = [...new Set([...fixtures.values()].flatMap(fixture => [`host:${fixture.host}`, `method:${fixture.method}`]))]
  const installation: SubappInstallation = {
    installationId, packageId: input.manifest.packageId, packageVersion: input.manifest.packageVersion,
    packageHash: "0".repeat(64), state: "starting", createdAt: now, updatedAt: now,
    grant: { installationId, packageId: input.manifest.packageId, packageVersion: input.manifest.packageVersion, grantedAt: now, capabilities, scopedCapabilities: networkScopes.length === 0 ? [] : [{ name: "network.fetch", scopes: networkScopes }] },
  }
  let deniedRequests = 0
  let fixtureRequests = 0
  let runtime: ElectronSubappRuntime | undefined
  let storageRoot: string | undefined
  let storage: SubappSdkBrokerDispatcher | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (input.temporaryStorage === true) {
      // 位于构建任务临时目录，不复用生产 installation、workspace 或审计数据。
      storageRoot = await mkdtemp(path.join(path.dirname(input.directory), "diagnostic-data-"))
      storage = new SubappSdkBrokerDispatcher(storageRoot, { id: "diagnostic", root: storageRoot })
      await storage.configureRecordModels(installationId, input.manifest.recordModels ?? [])
    }
    runtime = new ElectronSubappRuntime({
      host: input.host, preload: input.preload, installation, packageRoot: input.directory,
      dispatcher: { async dispatch(request) {
        if (request.request.operation === "network.fetch") {
          request.signal?.throwIfAborted()
          const value = request.request.payload["url"]
          const requestedMethod = request.request.payload["method"]
          const scopes = request.installation.grant.scopedCapabilities.find(capability => capability.name === "network.fetch")?.scopes ?? []
          try {
            if (typeof value !== "string" || value.length > 2_048 || typeof requestedMethod !== "string" || !request.installation.grant.capabilities.includes("network.fetch")) throw new Error()
            const url = new URL(value)
            url.hash = ""
            const method = requestedMethod.toUpperCase()
            const fixture = fixtures.get(`${method} ${url.href}`)
            if (fixture === undefined || !scopes.includes(`host:${url.hostname.toLowerCase()}`) || !scopes.includes(`method:${method}`) || fixtureRequests >= 32) throw new Error()
            fixtureRequests += 1
            return { status: fixture.status, body: fixture.body }
          } catch {
            deniedRequests += 1
            throw new SubappPackageError("网络诊断没有匹配的已声明模拟响应。")
          }
        }
        if (storage !== undefined && diagnosticStorageOperations.has(request.request.operation)) {
          try { return await storage.dispatch(request) }
          catch (error) {
            if (error instanceof SubappPackageError || error instanceof StorageDeniedError || error instanceof StorageQuotaError || error instanceof SubappResourceQuotaError) deniedRequests += 1
            throw error
          }
        }
        deniedRequests += 1
        throw new SubappPackageError("运行诊断不授予该平台能力。")
      } },
      methods: input.manifest.service.methods ?? [], uiStorageWritesAllowed: false, allowedOrigins: new Set(), diagnostic: true,
    })
    const start = runtime.start()
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new SubappPackageError("Subapp 运行诊断启动超时。")), 8_000) })
    await Promise.race([start, timeout])
    if (timer !== undefined) clearTimeout(timer)
    let job: SubappRuntimeDiagnosticResult["job"]
    let jobTimedOut = false
    if (input.jobInput !== undefined) {
      if (!capabilities.includes("jobs.manage")) job = { status: "skipped", code: "capability_required" }
      else {
        const jobId = randomUUID()
        const controller = new AbortController()
        let progressCount = 0
        const execution = createElectronSubappJobExecutor().execute({ jobId, installationId, trigger: "manual", origin: "subapp", state: "running", createdAt: now, updatedAt: now, input: input.jobInput, attempt: 1 }, controller.signal, async progress => {
          if (controller.signal.aborted || !Number.isFinite(progress.current) || progress.current < 0 || (progress.total !== undefined && (!Number.isFinite(progress.total) || progress.total < progress.current)) || progressCount >= 100) throw new SubappPackageError("诊断 Job progress 无效或超过上限。")
          progressCount += 1
        }).then(() => "passed" as const, () => "failed" as const)
        const jobTimeout = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), 3_000) })
        const outcome = await Promise.race([execution, jobTimeout])
        if (timer !== undefined) clearTimeout(timer)
        if (outcome === "timeout") {
          jobTimedOut = true
          controller.abort()
          await runtime.stop()
          await execution
          job = { status: "failed", code: "timeout", progressCount }
        } else job = outcome === "passed" ? { status: "passed", progressCount } : { status: "failed", code: "execution_failed", progressCount }
      }
    }
    const cases: SubappRuntimeDiagnosticResult["cases"] = []
    for (let index = 0; index < input.cases.length; index += 1) cases.push(jobTimedOut ? { method: input.cases[index]!.method, status: "skipped", code: "runtime_unavailable" } : await runtime.diagnoseCase(input.cases[index]!, index))
    return { startup: "loaded", consoleErrors: runtime.diagnosticConsoleErrors, consoleLocations: runtime.diagnosticConsoleLocations, deniedRequests, storageMode: input.temporaryStorage === true ? "temporary" : "denied", temporaryStorageCapabilities: capabilities.filter(capability => diagnosticStorageCapabilities.includes(capability)), networkMode: fixtures.size === 0 ? "denied" : "fixtures", ...(job === undefined ? {} : { job }), cases }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    try { await runtime?.stop() }
    finally {
      try { await storage?.close() }
      finally {
        try { if (storageRoot !== undefined) await rm(storageRoot, { recursive: true, force: true }) }
        finally { diagnosticActive = false }
      }
    }
  }
}

const normalizedOrigin = (value: string): string | undefined => {
  try { return new URL(value).origin } catch { return undefined }
}

/** Host allows only the declared app origin and its auth redirect origins for top-level UI navigation. */
const externalUiAllowedOrigins = (manifestUrl: string, redirectOrigins: ReadonlySet<string>): ReadonlySet<string> => {
  const origin = normalizedOrigin(manifestUrl)
  return new Set([
    ...(origin === undefined ? [] : [origin]),
    ...redirectOrigins,
  ])
}

/** 仅授予的 origin 可在 UI frame 中加载；Host 页面自身仍锁定在 pi-subapp origin。 */
const allowedEmbedOrigins = (installation: SubappInstallation): ReadonlySet<string> => {
  const grant = installation.grant.scopedCapabilities.find(capability => capability.name === "external.embed")
  if (!installation.grant.capabilities.includes("external.embed") || grant === undefined) return new Set()
  return new Set(grant.scopes.filter(scope => !scope.startsWith("redirect:")).map(scope => normalizedOrigin(scope.replace(/^origin:/, ""))).filter((origin): origin is string => origin !== undefined))
}

const allowedEmbedRedirectOrigins = (installation: SubappInstallation): ReadonlySet<string> => {
  const grant = installation.grant.scopedCapabilities.find(capability => capability.name === "external.embed")
  if (!installation.grant.capabilities.includes("external.embed") || grant === undefined) return new Set()
  return new Set(grant.scopes.filter(scope => scope.startsWith("redirect:")).map(scope => normalizedOrigin(scope.slice("redirect:".length))).filter((origin): origin is string => origin !== undefined))
}

/** 本地页面的网络规则由 Host 添加到响应头，应用自身的 meta 标签不能放宽它。 */
const localContentPolicy = (installation: SubappInstallation): string => {
  const frames = [...allowedEmbedOrigins(installation), ...allowedEmbedRedirectOrigins(installation)]
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'none'",
    `frame-src ${frames.length === 0 ? "'none'" : frames.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ")
}

/** Host Proxy 唯一可用的 Service RPC；Service Runtime 停止或未注册时失败关闭。 */
export const createElectronSubappJobExecutor = (): SubappJobExecutor => ({
  settlesCancellation: true,
  async execute(job, signal, reportProgress) {
    const service = serviceSenders.get(job.installationId)
    if (service === undefined || service.isDestroyed()) throw new Error("Subapp Service Runtime 未运行。")
    if (signal.aborted) throw new Error("Subapp Job 已取消。")
    await new Promise<void>((resolve, reject) => {
      const executionId = randomUUID()
      let graceTimer: ReturnType<typeof setTimeout> | undefined
      let cancellation: Promise<void> | undefined
      const cleanup = (): void => {
        if (graceTimer !== undefined) clearTimeout(graceTimer)
        if (activeJobByInstallation.get(job.installationId)?.jobId === job.jobId) activeJobByInstallation.delete(job.installationId)
        signal.removeEventListener("abort", abort)
      }
      const finishCancellation = (): Promise<void> => {
        cancellation ??= (async () => {
          const pending = pendingJobs.get(job.jobId)
          if (pending === undefined) return
          pendingJobs.delete(job.jobId)
          if (activeJobByInstallation.get(job.installationId)?.jobId === job.jobId) activeJobByInstallation.delete(job.installationId)
          try { await serviceRestarters.get(service.id)?.() }
          finally { pending.reject(new Error("Subapp Job 已取消。")) }
        })()
        return cancellation
      }
      const abort = (): void => {
        const pending = pendingJobs.get(job.jobId)
        if (pending === undefined || pending.cancelled) return
        pending.cancelled = true
        // 即使 handler 忽略取消，旧 sender 也不能再发起 Broker 操作。
        sdkSenders.delete(service.id)
        try { service.send("pi-subapp:job-cancel", { jobId: job.jobId, executionId }) } catch { /* Service 已退出，仍需收敛。 */ }
        graceTimer = setTimeout(() => { void finishCancellation().catch(() => {}) }, jobCancellationGraceMs)
      }
      signal.addEventListener("abort", abort, { once: true })
      pendingJobs.set(job.jobId, { installationId: job.installationId, executionId, cancelled: false, finishCancellation, reportProgress, resolve: () => { cleanup(); resolve() }, reject: error => { cleanup(); reject(error) } })
      const occurrenceId = job.recurrence === undefined ? job.jobId : `${job.jobId}:${job.scheduledAt}`
      activeJobByInstallation.set(job.installationId, { jobId: job.jobId, occurrenceId, signal })
      try { service.send("pi-subapp:job-request", { jobId: job.jobId, executionId, occurrenceId, input: job.input }) }
      catch (error) {
        const pending = pendingJobs.get(job.jobId)
        pendingJobs.delete(job.jobId)
        pending?.reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  },
})

export const createElectronSubappToolRpc = (): SubappToolRpc => ({
  async invoke(request) {
    const service = serviceSenders.get(request.installationId)
    if (service === undefined || service.isDestroyed()) return { ok: false, code: "runtime_unavailable", message: "Subapp Service Runtime 未运行。" }
    return await new Promise<SubappToolRpcResponse>(resolve => {
      const timer = setTimeout(() => {
        if (pendingToolCalls.delete(request.requestId)) resolve({ ok: false, code: "timeout", message: "Subapp Tool 调用超时。" })
      }, toolTimeoutMs)
      pendingToolCalls.set(request.requestId, { installationId: request.installationId, resolve: response => { clearTimeout(timer); resolve(response) } })
      service.send("pi-subapp:tool-request", request)
    })
  },
})

export interface SubappSdkDispatcher {
  dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; uiStorageWritesAllowed?: boolean; jobId?: string; occurrenceId?: string; signal?: AbortSignal }): Promise<unknown>
}

/** 必须在 app.whenReady() 前调用；否则 Electron 不会把自定义 scheme 当成安全标准 origin。 */
export const registerSubappScheme = (): void => {
  if (schemeRegistered) return
  protocol.registerSchemesAsPrivileged([{
    scheme,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  }])
  schemeRegistered = true
}

/** 在 app ready 后安装一次受控 package 协议。 */
export const installSubappProtocol = (): void => {
  if (protocolInstalled) return
  protocolInstalled = true
  // 本应用没有向任意页面授予 Chromium permission 的需求；Subapp 尤其不能读取 / 写入系统剪贴板。
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  ipcMain.handle("pi-subapp:job-progress", async (event, input: unknown) => {
    if (!isJobProgress(input)) throw new SubappPackageError("无效 Subapp Job progress。")
    const pending = pendingJobs.get(input.jobId)
    if (pending === undefined || pending.executionId !== input.executionId || pending.cancelled || serviceSenders.get(pending.installationId)?.id !== event.sender.id) throw new SubappPackageError("不受信任的 Subapp Job progress。")
    await pending.reportProgress(input.progress)
  })
  ipcMain.handle("pi-subapp:job-result", async (event, input: unknown) => {
    if (!isJobResult(input)) throw new SubappPackageError("无效 Subapp Job 响应。")
    const pending = pendingJobs.get(input.jobId)
    if (pending === undefined || pending.executionId !== input.executionId || serviceSenders.get(pending.installationId)?.id !== event.sender.id) throw new SubappPackageError("不受信任的 Subapp Job 响应。")
    if (pending.cancelled) { await pending.finishCancellation(); return }
    pendingJobs.delete(input.jobId)
    if (input.ok) pending.resolve(); else pending.reject(new Error(input.message ?? "Subapp Job 执行失败。"))
  })
  ipcMain.handle("pi-subapp:tool-result", async (event, input: unknown) => {
    if (!isToolResult(input)) throw new SubappPackageError("无效 Subapp Tool 响应。")
    const pending = pendingToolCalls.get(input.requestId)
    if (pending === undefined || serviceSenders.get(pending.installationId)?.id !== event.sender.id) throw new SubappPackageError("不受信任的 Subapp Tool 响应。")
    pendingToolCalls.delete(input.requestId)
    pending.resolve(input.response)
  })
  ipcMain.handle("pi-subapp:service-result", async (event, input: unknown) => {
    if (typeof input !== "object" || input === null || typeof (input as { requestId?: unknown }).requestId !== "string" || typeof (input as { ok?: unknown }).ok !== "boolean") throw new SubappPackageError("无效的 Subapp Service 响应。")
    const result = input as { requestId: string; ok: boolean; value?: unknown }
    const pending = pendingServiceCalls.get(result.requestId)
    if (pending === undefined || pending.senderId !== event.sender.id) throw new SubappPackageError("不受信任的 Subapp Service 响应。")
    pendingServiceCalls.delete(result.requestId)
    pending.resolve({ ok: result.ok, value: result.value })
  })
  ipcMain.handle("pi-subapp:service-cancel", async (event, input: unknown) => {
    if (typeof input !== "object" || input === null || typeof (input as { callId?: unknown }).callId !== "string") throw new SubappPackageError("无效的 Subapp Service 取消请求。")
    const cancel = uiServiceCancellers.get(event.sender.id)
    if (cancel === undefined) throw new SubappPackageError("不受信任的 Subapp Service 取消请求。")
    cancel((input as { callId: string }).callId)
  })
  ipcMain.handle("pi-subapp:sdk", async (event, request: unknown) => {
    const dispatch = sdkSenders.get(event.sender.id)
    if (dispatch === undefined || !isSdkRequest(request)) throw new SubappPackageError("不受信任或无效的 Subapp SDK 请求。")
    return await dispatch(request)
  })
  installPackageProtocol(protocol)
}

const installPackageProtocol = (targetProtocol: Pick<typeof protocol, "handle">): void => {
  if (installedProtocolSessions.has(targetProtocol)) return
  installedProtocolSessions.add(targetProtocol)
  targetProtocol.handle(scheme, async request => {
    const url = new URL(request.url)
    const packageInfo = packageRoots.get(url.hostname)
    if (packageInfo === undefined) return new Response("not found", { status: 404 })
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "")
    if (relative === "service/index.html") {
      return new Response("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; connect-src 'none'; object-src 'none'\"><script src=\"./index.js\"></script>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    }
    const target = path.resolve(packageInfo.directory, relative)
    if (!target.startsWith(`${packageInfo.directory}${path.sep}`)) return new Response("forbidden", { status: 403 })
    try {
      const bytes = await readFile(target)
      const type = target.endsWith(".html") ? "text/html; charset=utf-8" : target.endsWith(".js") ? "text/javascript; charset=utf-8" : target.endsWith(".css") ? "text/css; charset=utf-8" : "application/octet-stream"
      return new Response(bytes, { headers: { "content-type": type, "content-security-policy": packageInfo.policy } })
    } catch {
      return new Response("not found", { status: 404 })
    }
  })
}

/**
 * 正式 Runtime Adapter：package JS 仅在两个 sandboxed WebContentsView 中加载。
 * UI view 可挂到宿主窗口；Service view 以 1px 隐藏视图运行，页面关闭后仍可继续承载后续工具 RPC。
 */
export class ElectronSubappRuntimeFactory implements SubappRuntimeFactory {
  readonly #host: BrowserWindow
  readonly #preload: string
  readonly #resolvePackage: (installation: SubappInstallation) => Promise<{ directory: string; manifest: SubappPackageManifest }>
  readonly #dispatcher: SubappSdkDispatcher
  readonly #onServiceCrash?: (installationId: string, message: string, runtime: SubappRuntimeHandle) => void
  readonly #onUiClose?: (installationId: string) => void

  constructor(input: { host: BrowserWindow; preload: string; resolvePackage: (installation: SubappInstallation) => Promise<{ directory: string; manifest: SubappPackageManifest }>; dispatcher: SubappSdkDispatcher; onServiceCrash?: (installationId: string, message: string, runtime: SubappRuntimeHandle) => void; onUiClose?: (installationId: string) => void }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#resolvePackage = input.resolvePackage
    this.#dispatcher = input.dispatcher
    this.#onServiceCrash = input.onServiceCrash
    this.#onUiClose = input.onUiClose
  }

  async create(installation: SubappInstallation): Promise<SubappRuntimeHandle> {
    const { directory: packageRoot, manifest } = await this.#resolvePackage(installation)
    const externalUi = manifest.externalUi?.url
    if (externalUi !== undefined && !allowedEmbedOrigins(installation).has(normalizedOrigin(externalUi) ?? ""))
      throw new SubappPackageError("外部页面的 origin 未获 external.embed 授权。")
    return new ElectronSubappRuntime({ host: this.#host, preload: this.#preload, installation, packageRoot, dispatcher: this.#dispatcher, methods: manifest.service.methods ?? [], uiStorageWritesAllowed: manifest.formatVersion === 1, externalUi, allowedOrigins: externalUi === undefined ? new Set() : externalUiAllowedOrigins(externalUi, allowedEmbedRedirectOrigins(installation)), onServiceCrash: this.#onServiceCrash, onUiClose: this.#onUiClose })
  }
}

const isJobProgress = (value: unknown): value is { jobId: string; executionId: string; progress: { current: number; total?: number; message?: string } } =>
  typeof value === "object" && value !== null && typeof (value as { jobId?: unknown }).jobId === "string" && typeof (value as { executionId?: unknown }).executionId === "string" && typeof (value as { progress?: unknown }).progress === "object" && (value as { progress?: unknown }).progress !== null

const isJobResult = (value: unknown): value is { jobId: string; executionId: string; ok: boolean; message?: string } =>
  typeof value === "object" && value !== null && typeof (value as { jobId?: unknown }).jobId === "string" && typeof (value as { executionId?: unknown }).executionId === "string" && typeof (value as { ok?: unknown }).ok === "boolean"

const isToolResult = (value: unknown): value is { requestId: string; response: SubappToolRpcResponse } =>
  typeof value === "object" && value !== null && typeof (value as { requestId?: unknown }).requestId === "string"
  && typeof (value as { response?: unknown }).response === "object" && (value as { response?: unknown }).response !== null

const isSdkRequest = (value: unknown): value is SubappSdkRequest =>
  typeof value === "object" && value !== null
  && typeof (value as { operation?: unknown }).operation === "string"
  && typeof (value as { payload?: unknown }).payload === "object"
  && (value as { payload?: unknown }).payload !== null

type ServiceCallResult = { ok: true; value: unknown } | { ok: false; code: string; message: string }
type ServiceCallCancellation = "cancelled" | "timeout" | "runtime_unavailable"
type ActiveServiceCall = { callId: string; senderId: number; cancel: (reason: ServiceCallCancellation) => void; done: Promise<void> }

const serviceError = (code: string, message: string): ServiceCallResult => ({ ok: false, code, message })

class ElectronSubappRuntime implements SubappRuntimeHandle {
  readonly #host: BrowserWindow
  readonly #preload: string
  readonly #installation: SubappInstallation
  readonly #packageRoot: string
  readonly #dispatcher: SubappSdkDispatcher
  readonly #methods: ReadonlyMap<string, SubappServiceMethod>
  readonly #uiStorageWritesAllowed: boolean
  readonly #onServiceCrash?: (installationId: string, message: string, runtime: SubappRuntimeHandle) => void
  readonly #onUiClose?: (installationId: string) => void
  readonly #externalUi: string | undefined
  readonly #allowedOrigins: ReadonlySet<string>
  readonly #diagnostic: boolean
  #diagnosticConsoleErrors = 0
  readonly #diagnosticConsoleLocations: { source: string; line: number }[] = []
  readonly #lifetime = new AbortController()
  #ui: WebContentsView | undefined
  #uiVisible = false
  #uiBounds: { x: number; y: number; width: number; height: number } | undefined
  #uiRecovery: Promise<void> | undefined
  #service: WebContentsView | undefined
  #stopping = false
  #activeServiceCall: ActiveServiceCall | undefined
  readonly #inflightSdk = new Set<Promise<unknown>>()
  readonly #inflightServiceSdk = new Set<Promise<unknown>>()
  #stopThemeListener: (() => void) | undefined
  #stopFrameHeaders: (() => void) | undefined

  constructor(input: { host: BrowserWindow; preload: string; installation: SubappInstallation; packageRoot: string; dispatcher: SubappSdkDispatcher; methods: readonly SubappServiceMethod[]; uiStorageWritesAllowed: boolean; externalUi?: string; allowedOrigins: ReadonlySet<string>; onServiceCrash?: (installationId: string, message: string, runtime: SubappRuntimeHandle) => void; onUiClose?: (installationId: string) => void; diagnostic?: boolean }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#installation = input.installation
    this.#packageRoot = input.packageRoot
    this.#dispatcher = input.dispatcher
    this.#methods = new Map(input.methods.map(method => [method.name, method]))
    this.#uiStorageWritesAllowed = input.uiStorageWritesAllowed
    this.#onServiceCrash = input.onServiceCrash
    this.#onUiClose = input.onUiClose
    this.#externalUi = input.externalUi
    this.#allowedOrigins = input.allowedOrigins
    this.#diagnostic = input.diagnostic === true
  }

  get diagnosticConsoleErrors(): number { return this.#diagnosticConsoleErrors }
  get diagnosticConsoleLocations(): { source: string; line: number }[] { return [...this.#diagnosticConsoleLocations] }

  #recordDiagnosticConsole(sourceId: string, line: number): void {
    this.#diagnosticConsoleErrors = Math.min(100, this.#diagnosticConsoleErrors + 1)
    if (this.#diagnosticConsoleLocations.length >= 8 || !Number.isSafeInteger(line) || line < 1 || line > 1_000_000) return
    try {
      const url = new URL(sourceId)
      const source = url.pathname.replace(/^\/+/, "")
      if (url.protocol !== `${scheme}:` || url.hostname !== this.#installation.installationId || source.length > 180 || !/^(?:ui|service)\/[a-zA-Z0-9._/-]+$/.test(source) || source.split("/").some(part => part === ".." || part === "." || part === "")) return
      if (!this.#diagnosticConsoleLocations.some(item => item.source === source && item.line === line)) this.#diagnosticConsoleLocations.push({ source, line })
    } catch { /* 不返回页面自定义日志或外部地址。 */ }
  }

  async diagnoseCase(item: SubappRuntimeDiagnosticCase, index: number): Promise<SubappRuntimeDiagnosticResult["cases"][number]> {
    if (!this.#diagnostic || this.#ui === undefined) throw new SubappPackageError("运行诊断尚未启动。")
    const method = this.#methods.get(item.method)
    if (method !== undefined && method.requiredCapabilities.some(capability => !this.#installation.grant.capabilities.includes(capability))) return { method: item.method, status: "skipped", code: "capability_required" }
    const result = await this.#callService(this.#ui, { callId: String(index + 1), method: item.method, input: item.input, timeoutMs: 3_000 })
    if (!result.ok) return { method: item.method, status: "failed", code: result.code }
    if (Object.hasOwn(item, "expected") && !isDeepStrictEqual(result.value, item.expected)) return { method: item.method, status: "failed", code: "unexpected_result" }
    return { method: item.method, status: "passed" }
  }

  async start(): Promise<void> {
    if (this.#host.isDestroyed()) throw new SubappPackageError("宿主窗口已关闭，拒绝启动 Subapp Runtime。")
    packageRoots.set(this.#installation.installationId, { directory: this.#packageRoot, policy: localContentPolicy(this.#installation) })
    const embedOrigins = allowedEmbedOrigins(this.#installation)
    const redirectOrigins = allowedEmbedRedirectOrigins(this.#installation)
    const partition = `${this.#diagnostic ? "" : "persist:"}subapp-${this.#installation.installationId}`
    const isolatedSession = session.fromPartition(partition)
    installPackageProtocol(isolatedSession.protocol)
    if (this.#diagnostic) restrictDiagnosticSession(isolatedSession, this.#installation.installationId)
    isolatedSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "clipboard-sanitized-write" && embedOrigins.size > 0))
    isolatedSession.setPermissionCheckHandler((_contents, permission) => permission === "clipboard-sanitized-write" && embedOrigins.size > 0)
    // 第三方嵌入不接管系统下载；避免意外写入用户目录或触发未知文件类型。
    isolatedSession.on("will-download", event => event.preventDefault())
    const options = { preload: this.#preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, ...(this.#diagnostic ? { disableDialogs: true, disableWakeLocks: true, devTools: false } : {}) }
    // 单独持久 partition 保存第三方登录态；不混入 Host 主窗口 cookie。
    this.#ui = new WebContentsView({ webPreferences: { ...options, ...(this.#externalUi === undefined ? {} : { preload: undefined }), partition } })
    this.#service = new WebContentsView({ webPreferences: { ...options, ...(this.#diagnostic ? { partition } : {}) } })
    this.#host.contentView.addChildView(this.#ui)
    this.#host.contentView.addChildView(this.#service)
    this.#ui.setBorderRadius(12)
    this.#ui.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    this.#service.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    this.#configureView("ui", this.#ui)
    this.#configureView("service", this.#service)
    const publishTheme = (): void => this.#ui?.webContents.send("pi-subapp:theme", nativeTheme.shouldUseDarkColors ? "dark" : "light")
    nativeTheme.on("updated", publishTheme)
    this.#stopThemeListener = () => nativeTheme.removeListener("updated", publishTheme)
    if (this.#externalUi === undefined) {
      await this.#ui.webContents.loadURL(`${scheme}://${this.#installation.installationId}/ui/index.html`)
      await this.#service.webContents.loadURL(`${scheme}://${this.#installation.installationId}/service/index.html`)
    } else {
      // 外部页面可能在登录前主动 abort 一次导航；UI View 已创建，Runtime 不应因此整体失败。
      await Promise.all([
        this.#ui.webContents.loadURL(this.#externalUi).catch(error => {
          // 站点登录页主动 abort 第一次跳转是正常流程，后续页面仍会继续导航。
          if (error instanceof Error && !/ERR_ABORTED/.test(error.message)) throw error
        }),
        this.#service.webContents.loadURL(`${scheme}://${this.#installation.installationId}/service/index.html`),
      ])
    }
    if (this.#service === undefined || this.#service.webContents.isDestroyed() || this.#service.webContents.isCrashed()) throw new SubappPackageError("Subapp Service Runtime 启动失败。")
    if (!this.#stopping) serviceSenders.set(this.#installation.installationId, this.#service.webContents)
    const embedResponseOrigins = new Set([...embedOrigins, ...redirectOrigins])
    if (embedResponseOrigins.size > 0) {
      isolatedSession.webRequest.onHeadersReceived({ urls: [...embedResponseOrigins].map(origin => `${origin}/*`) }, (details, callback) => {
        if (details.resourceType !== "subFrame") { callback({}); return }
        const headers = { ...details.responseHeaders }
        for (const key of Object.keys(headers)) {
          if (/^x-frame-options$/i.test(key)) delete headers[key]
          else if (/^content-security-policy$/i.test(key)) {
            // 只去掉嵌入限制，保留脚本、网络和其他 CSP 防护。
            const policies = headers[key]?.map(value => value.split(";").filter(directive => !/^\s*frame-ancestors(?:\s|$)/i.test(directive)).join(";").trim()).filter(Boolean)
            if (policies === undefined || policies.length === 0) delete headers[key]
            else headers[key] = policies
          }
        }
        callback({ responseHeaders: headers })
      })
      this.#stopFrameHeaders = () => { isolatedSession.webRequest.onHeadersReceived(null) }
    }
    publishTheme()
  }

  #configureView(source: "ui" | "service", view: WebContentsView): void {
    if (this.#diagnostic) {
      view.webContents.setAudioMuted(true)
      view.webContents.on("console-message", details => { if (details.level === "error") this.#recordDiagnosticConsole(details.sourceId, details.lineNumber) })
    }
    const embedOrigins = allowedEmbedOrigins(this.#installation)
    const redirectOrigins = allowedEmbedRedirectOrigins(this.#installation)
    sdkSenders.set(view.webContents.id, async request => {
      if (this.#stopping) throw new SubappPackageError("Subapp Runtime 正在停止。")
      if (request.operation === "service.call") {
        if (this.#diagnostic) return serviceError("denied", "诊断期间 UI 不自动调用 Service。")
        if (source !== "ui" || this.#externalUi !== undefined) return serviceError("denied", "仅本地 UI 可以调用 Service。")
        return await this.#callService(view, request.payload)
      }
      const job = source === "service" ? activeJobByInstallation.get(this.#installation.installationId) : undefined
      const signal = job?.signal === undefined ? this.#lifetime.signal : AbortSignal.any([this.#lifetime.signal, job.signal])
      const pending = this.#dispatcher.dispatch({ installation: this.#installation, source, request, uiStorageWritesAllowed: this.#uiStorageWritesAllowed, jobId: job?.jobId, occurrenceId: job?.occurrenceId, signal })
      this.#inflightSdk.add(pending)
      if (source === "service") this.#inflightServiceSdk.add(pending)
      try { return await pending } finally { this.#inflightSdk.delete(pending); this.#inflightServiceSdk.delete(pending) }
    })
    if (source === "service") {
      serviceRestarters.set(view.webContents.id, async () => await this.#restartService(view))
    } else {
      const senderId = view.webContents.id
      const cancelUiCall = (): void => {
        if (this.#activeServiceCall?.senderId === senderId) this.#activeServiceCall.cancel("runtime_unavailable")
      }
      uiServiceCancellers.set(senderId, callId => {
        const active = this.#activeServiceCall
        if (active?.senderId === senderId && active.callId === callId) active.cancel("cancelled")
      })
      // WebContents 可在刷新或渲染进程崩溃后复用，但旧文档的调用不能继续占用新页面的调用槽。
      view.webContents.on("did-start-navigation", details => {
        if (details.isMainFrame && !details.isSameDocument) cancelUiCall()
      })
      view.webContents.on("render-process-gone", cancelUiCall)
      view.webContents.once("destroyed", () => {
        sdkSenders.delete(senderId)
        uiServiceCancellers.delete(senderId)
        cancelUiCall()
      })
    }
    // 顶层 externalUi 是浏览器页面，不是 iframe；只允许其声明 origin 的主框导航。
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    view.webContents.on("will-navigate", event => {
      if (source !== "ui" || this.#externalUi === undefined) { event.preventDefault(); return }
      const origin = normalizedOrigin(event.url)
      if (origin === undefined || !this.#allowedOrigins.has(origin)) event.preventDefault()
    })
    view.webContents.on("will-frame-navigate", event => {
      const origin = normalizedOrigin(event.url)
      const topLevelExternalUi = event.isMainFrame && source === "ui" && this.#externalUi !== undefined
      if ((event.isMainFrame && !topLevelExternalUi) || source === "service" || origin === undefined || (topLevelExternalUi ? !this.#allowedOrigins.has(origin) : (!embedOrigins.has(origin) && !redirectOrigins.has(origin)))) event.preventDefault()
    })
    view.webContents.on("will-redirect", event => {
      const origin = normalizedOrigin(event.url)
      const topLevelExternalUi = event.isMainFrame && source === "ui" && this.#externalUi !== undefined
      if ((event.isMainFrame && !topLevelExternalUi) || source === "service" || origin === undefined || (topLevelExternalUi ? !this.#allowedOrigins.has(origin) : (!embedOrigins.has(origin) && !redirectOrigins.has(origin)))) event.preventDefault()
    })
    view.webContents.on("will-attach-webview", event => event.preventDefault())
    if (source === "ui") view.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return
      if (input.key === "Escape") { event.preventDefault(); this.#onUiClose?.(this.#installation.installationId); return }
      if ((input.control || input.meta) && ["c", "v", "x"].includes(input.key.toLowerCase())) event.preventDefault()
    })
    if (source === "service") view.webContents.once("render-process-gone", (_event, details) => {
      if (!this.#stopping && this.#service === view) this.#onServiceCrash?.(this.#installation.installationId, `Service Runtime 崩溃：${details.reason}`, this)
    })
  }

  async #callService(ui: WebContentsView, payload: Record<string, unknown>): Promise<ServiceCallResult> {
    const { callId, method, input, timeoutMs } = payload
    if (typeof callId !== "string" || !/^[0-9]{1,20}$/.test(callId) || typeof method !== "string") return serviceError("invalid_argument", "Service 调用参数无效。")
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || typeof timeoutMs !== "number" || timeoutMs < 1 || timeoutMs > 30_000)) return serviceError("invalid_argument", "Service 调用超时必须为 1 至 30000 毫秒。")
    const declaration = this.#methods.get(method)
    if (declaration === undefined || !declaration.allowedCallers.includes("ui")) return serviceError("undeclared", "Service 方法未声明或不允许 UI 调用。")
    if (!isServiceJson(input) || !matchesServiceSchema(input, declaration.inputSchema)) return serviceError("invalid_argument", "Service 方法输入不符合声明。")
    if (declaration.requiredCapabilities.some(capability => !this.#installation.grant.capabilities.includes(capability))) return serviceError("denied", "Service 方法所需能力未获授权。")
    if (this.#activeServiceCall !== undefined) return serviceError("busy", "该应用已有 Service 调用正在执行。")

    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    let interrupt!: (reason: ServiceCallCancellation) => void
    const interrupted = new Promise<ServiceCallCancellation>(resolve => { interrupt = resolve })
    let cancellation: ServiceCallCancellation | undefined
    let view: WebContentsView | undefined
    let requestId: string | undefined
    let reply: Promise<{ ok: boolean; value?: unknown }> | undefined
    const pendingSdk = new Set<Promise<unknown>>()
    const controller = new AbortController()
    const record: ActiveServiceCall = {
      callId, senderId: ui.webContents.id, done,
      cancel: reason => {
        if (cancellation !== undefined) return
        cancellation = reason
        controller.abort()
        if (view !== undefined) {
          sdkSenders.delete(view.webContents.id)
          if (requestId !== undefined && !view.webContents.isDestroyed()) {
            try { view.webContents.send("pi-subapp:service-cancel", { requestId }) } catch { /* Service 已退出。 */ }
          }
        }
        interrupt(reason)
      },
    }
    this.#activeServiceCall = record
    const timer = setTimeout(() => record.cancel("timeout"), typeof timeoutMs === "number" ? timeoutMs : 30_000)
    try {
      // 与常驻 Service 使用不同的内存 Session；销毁本次调用不应影响 Job 或 Tool。
      const partition = `subapp-rpc-${this.#installation.installationId}`
      const rpcSession = session.fromPartition(partition)
      installPackageProtocol(rpcSession.protocol)
      if (this.#diagnostic) restrictDiagnosticSession(rpcSession, this.#installation.installationId)
      rpcSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      rpcSession.setPermissionCheckHandler(() => false)
      view = new WebContentsView({ webPreferences: { preload: this.#preload, partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, ...(this.#diagnostic ? { disableDialogs: true, disableWakeLocks: true, devTools: false } : {}) } })
      if (this.#diagnostic) {
        view.webContents.setAudioMuted(true)
        view.webContents.on("console-message", details => { if (details.level === "error") this.#recordDiagnosticConsole(details.sourceId, details.lineNumber) })
      }
      this.#host.contentView.addChildView(view)
      view.setBounds({ x: 0, y: 0, width: 1, height: 1 })
      const contents = view.webContents
      const allowed = new Set(declaration.requiredCapabilities)
      const grant = { ...this.#installation.grant, capabilities: this.#installation.grant.capabilities.filter(capability => allowed.has(capability)), scopedCapabilities: this.#installation.grant.scopedCapabilities.filter(capability => allowed.has(capability.name)) }
      const installation = { ...this.#installation, grant }
      sdkSenders.set(contents.id, async request => {
        if (cancellation !== undefined || this.#stopping || request.operation === "service.call") throw new SubappPackageError("Service 调用已结束。")
        const pending = this.#dispatcher.dispatch({ installation, source: "service", request, uiStorageWritesAllowed: this.#uiStorageWritesAllowed, signal: controller.signal })
        pendingSdk.add(pending)
        this.#inflightSdk.add(pending)
        try { return await pending } finally { pendingSdk.delete(pending); this.#inflightSdk.delete(pending) }
      })
      contents.setWindowOpenHandler(() => ({ action: "deny" }))
      contents.on("will-navigate", event => event.preventDefault())
      contents.on("will-frame-navigate", event => event.preventDefault())
      contents.on("will-redirect", event => event.preventDefault())
      contents.on("will-attach-webview", event => event.preventDefault())
      contents.once("render-process-gone", () => record.cancel("runtime_unavailable"))
      const loaded = contents.loadURL(`${scheme}://${this.#installation.installationId}/service/index.html`).then(() => "loaded" as const)
      if (await Promise.race([loaded, interrupted]) !== "loaded") return serviceError(cancellation ?? "runtime_unavailable", "Service 调用未完成。")
      if (cancellation !== undefined) return serviceError(cancellation, "Service 调用未完成。")
      requestId = randomUUID()
      reply = new Promise(resolve => { pendingServiceCalls.set(requestId!, { senderId: contents.id, resolve }) })
      contents.send("pi-subapp:service-request", { requestId, method, input })
      const outcome = await Promise.race([reply, interrupted])
      if (typeof outcome === "string" || cancellation !== undefined) {
        await Promise.race([reply, new Promise<void>(resolve => setTimeout(resolve, jobCancellationGraceMs))])
        return serviceError(cancellation ?? "runtime_unavailable", "Service 调用未完成。")
      }
      // handler 返回后禁止再发起 Broker 请求；已经进入 Broker 的操作仍须先收敛。
      sdkSenders.delete(contents.id)
      await Promise.race([Promise.allSettled([...pendingSdk]), interrupted])
      if (cancellation !== undefined) return serviceError(cancellation, "Service 调用未完成。")
      if (!outcome.ok) return serviceError("execution_failed", "Service 方法执行失败或未注册。")
      if (!isServiceJson(outcome.value) || !matchesServiceSchema(outcome.value, declaration.outputSchema)) return serviceError("invalid_result", "Service 方法输出不符合声明。")
      return { ok: true, value: outcome.value }
    } catch {
      return serviceError(cancellation ?? "runtime_unavailable", "Service Runtime 不可用。")
    } finally {
      clearTimeout(timer)
      if (requestId !== undefined) pendingServiceCalls.delete(requestId)
      if (view !== undefined) {
        sdkSenders.delete(view.webContents.id)
        if (!view.webContents.isDestroyed()) view.webContents.close()
        if (!this.#host.isDestroyed()) { try { this.#host.contentView.removeChildView(view) } catch { /* 宿主正在销毁。 */ } }
      }
      await Promise.allSettled([...pendingSdk])
      if (this.#activeServiceCall === record) this.#activeServiceCall = undefined
      finish()
    }
  }

  async #restartService(previous: WebContentsView): Promise<void> {
    if (this.#stopping || this.#service !== previous) return
    this.#service = undefined
    this.#detachService(previous)
    // 已经进入 Broker 的操作必须先收敛，终态不能承诺撤回其外部副作用。
    await Promise.allSettled([...this.#inflightServiceSdk])
    if (this.#stopping || this.#host.isDestroyed()) return
    const partition = `subapp-${this.#installation.installationId}`
    if (this.#diagnostic) {
      const isolatedSession = session.fromPartition(partition)
      installPackageProtocol(isolatedSession.protocol)
      restrictDiagnosticSession(isolatedSession, this.#installation.installationId)
    }
    const view = new WebContentsView({ webPreferences: { preload: this.#preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, ...(this.#diagnostic ? { partition, disableDialogs: true, disableWakeLocks: true, devTools: false } : {}) } })
    this.#service = view
    this.#host.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    this.#configureView("service", view)
    try {
      await view.webContents.loadURL(`${scheme}://${this.#installation.installationId}/service/index.html`)
      if (!this.#stopping && this.#service === view) serviceSenders.set(this.#installation.installationId, view.webContents)
    }
    catch (error) {
      if (!this.#stopping) this.#onServiceCrash?.(this.#installation.installationId, "取消后重建 Service Runtime 失败。", this)
      throw error
    }
  }

  #detachService(view: WebContentsView): void {
    const contents = view.webContents
    sdkSenders.delete(contents.id)
    serviceRestarters.delete(contents.id)
    if (serviceSenders.get(this.#installation.installationId)?.id === contents.id) serviceSenders.delete(this.#installation.installationId)
    for (const [jobId, pending] of pendingJobs) if (pending.installationId === this.#installation.installationId) { pendingJobs.delete(jobId); pending.reject(new Error("Subapp Service Runtime 已停止。")) }
    for (const [requestId, pending] of pendingToolCalls) if (pending.installationId === this.#installation.installationId) { pendingToolCalls.delete(requestId); pending.resolve({ ok: false, code: "runtime_unavailable", message: "Subapp Service Runtime 已停止。" }) }
    if (!contents.isDestroyed()) contents.close()
    if (!this.#host.isDestroyed()) {
      try { this.#host.contentView.removeChildView(view) } catch { /* 宿主可能正在销毁。 */ }
    }
  }

  setUiVisible(visible: boolean, bounds?: { x: number; y: number; width: number; height: number }): void | Promise<void> {
    try {
      if (this.#ui === undefined || this.#ui.webContents.isDestroyed()) throw new SubappPackageError("Subapp UI Runtime 未运行。")
      this.#uiVisible = visible
      if (visible && bounds !== undefined) this.#uiBounds = bounds
      if (this.#uiRecovery !== undefined) {
        if (visible) return this.#uiRecovery
        this.#ui.setBounds({ x: 0, y: 0, width: 1, height: 1 })
        this.#ui.webContents.setAudioMuted(true)
        return
      }
      if (this.#ui.webContents.isCrashed()) {
        if (!visible) {
          this.#ui.setBounds({ x: 0, y: 0, width: 1, height: 1 })
          this.#ui.webContents.setAudioMuted(true)
          return
        }
        // 只恢复 UI；重新创建整个 Runtime 会中断独立的 Service 和后台任务。
        const view = this.#ui
        const previousUrl = view.webContents.getURL()
        const origin = normalizedOrigin(previousUrl)
        const url = this.#externalUi === undefined
          ? `${scheme}://${this.#installation.installationId}/ui/index.html`
          : origin !== undefined && this.#allowedOrigins.has(origin) ? previousUrl : this.#externalUi
        const recovery = view.webContents.loadURL(url).then(async () => {
          if (this.#stopping || this.#ui !== view || view.webContents.isDestroyed() || view.webContents.isCrashed()) throw new SubappPackageError("Subapp UI Runtime 恢复失败。")
          this.#uiRecovery = undefined
          await this.setUiVisible(this.#uiVisible, this.#uiBounds)
          view.webContents.send("pi-subapp:theme", nativeTheme.shouldUseDarkColors ? "dark" : "light")
        })
        this.#uiRecovery = recovery
        return recovery.finally(() => { if (this.#uiRecovery === recovery) this.#uiRecovery = undefined })
      }
      this.#ui.setBounds(visible && bounds !== undefined ? bounds : { x: 0, y: 0, width: 1, height: 1 })
      this.#ui.webContents.setAudioMuted(!visible)
      this.#ui.webContents.send("pi-subapp:lifecycle", { type: visible ? "shown" : "hidden" })
    } catch (error) {
      // 不把 Electron 的 "Object has been destroyed" 泄漏给用户；交给 RuntimeManager 重建。
      if (error instanceof Error && /destroyed/i.test(error.message)) throw new SubappPackageError("Subapp UI Runtime 已失效，正在重建。")
      throw error
    }
  }

  async reloadUi(): Promise<void> {
    if (this.#ui === undefined || this.#ui.webContents.isDestroyed()) return
    if (this.#ui.webContents.isCrashed()) {
      await this.setUiVisible(this.#uiVisible, this.#ui.getBounds())
      return
    }
    this.#ui.webContents.reload()
  }

  async stop(): Promise<void> {
    this.#stopping = true
    this.#lifetime.abort()
    const serviceCall = this.#activeServiceCall
    serviceCall?.cancel("runtime_unavailable")
    this.#stopThemeListener?.()
    this.#stopThemeListener = undefined
    this.#stopFrameHeaders?.()
    this.#stopFrameHeaders = undefined
    for (const view of [this.#ui, this.#service]) {
      if (view !== undefined && !view.webContents.isDestroyed()) {
        sdkSenders.delete(view.webContents.id)
        uiServiceCancellers.delete(view.webContents.id)
      }
      if (view !== undefined && view === this.#service) {
        this.#detachService(view)
        continue
      }
      if (view !== undefined && !view.webContents.isDestroyed()) view.webContents.close()
      if (view !== undefined && !this.#host.isDestroyed()) {
        try {
          this.#host.contentView.removeChildView(view)
        } catch {
          // 宿主已进入销毁流程时 contentView 也会失效；视图随后由 Electron 一并清理。
        }
      }
    }
    this.#ui = undefined
    this.#service = undefined
    packageRoots.delete(this.#installation.installationId)
    await serviceCall?.done
    // 已发出的 Broker 操作可能仍有副作用；在撤权、升级或卸载返回前等待其收敛。
    await Promise.allSettled([...this.#inflightSdk])
  }
}
