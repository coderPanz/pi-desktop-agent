import path from "node:path"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"

import { ipcMain, nativeTheme, protocol, session, WebContentsView } from "electron"
import type { BrowserWindow, WebContents } from "electron"
import type { SubappCapabilityName, SubappInstallation, SubappPackageManifest, SubappSdkRequest, SubappServiceMethod, ViewSnapshot } from "@pi/shared-types"
import { SubappJobScheduler, type SubappJobExecutor } from "./job-scheduler.ts"
import type { SubappToolRpc, SubappToolRpcResponse } from "./extension-proxy.ts"

import type { SubappRuntimeFactory, SubappRuntimeHandle } from "./runtime-manager.ts"
import { SubappPackageError } from "./package-store.ts"
import { isServiceJson, matchesServiceSchema } from "./service-schema.ts"
import { SubappSdkBrokerDispatcher } from "./sdk-dispatcher.ts"
import { StorageDeniedError, StorageQuotaError } from "./storage-broker.ts"
import { SubappResourceQuotaError } from "./job-resource-governor.ts"
import { diagnosticMismatch } from "./diagnostic-assertions.ts"

const scheme = "pi-subapp"
const packageRoots = new Map<string, { directory: string; policy: string }>()
let sharedChatDirectory: string | undefined
export const configureSubappSharedChat = (directory: string): void => { sharedChatDirectory = path.resolve(directory) }
let protocolInstalled = false
let schemeRegistered = false
const sdkSenders = new Map<number, (request: SubappSdkRequest) => Promise<unknown>>()
const isClipboardPermission = (permission: string): boolean => ["clipboard-read", "clipboard-sanitized-write", "deprecated-sync-clipboard-read"].includes(permission)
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

type DiagnosticPath = readonly (string | number)[]
type DiagnosticBinding = { from: string; sourcePath: DiagnosticPath; targetPath: DiagnosticPath }
export type SubappRuntimeDiagnosticCase = { method: string; input: unknown; expected?: unknown; expectedSubset?: unknown; expectedError?: "invalid_argument" | "undeclared" | "execution_failed"; saveAs?: string; bindings?: readonly DiagnosticBinding[] }
export type SubappRuntimeDiagnosticNetworkFixture = { url: string; method: string; status: number; body: string }
export type SubappRuntimeDiagnosticAiFixture = { sessionName: string; profile: string; prompt: string; output: string }
export type SubappRuntimeDiagnosticUiStep = { action: "fill" | "click" | "exists" | "textIncludes"; selector: string; value?: string }
export type SubappRuntimeDiagnosticUiResult = { action: SubappRuntimeDiagnosticUiStep["action"]; status: "passed" | "failed" | "skipped"; code?: string }
export type SubappRuntimeDiagnosticUiServiceFailure = { method?: string; code: string }
export type SubappRuntimeDiagnosticCaseResult = { method: string; status: "passed" | "failed" | "skipped"; code?: string; hint?: string; missingCapabilities?: SubappCapabilityName[] }
export type SubappRuntimeDiagnosticResult = {
  startup: "loaded"
  consoleErrors: number
  consoleLocations: { source: string; line: number }[]
  deniedRequests: number
  storageMode: "denied" | "temporary"
  temporaryStorageCapabilities: SubappCapabilityName[]
  networkMode: "denied" | "fixtures"
  networkFixturesUsed: number
  aiMode: "denied" | "fixtures"
  aiFixtureRequests: number
  aiFixturesUsed: number
  uiServiceCalls: number
  uiServiceErrors: number
  uiServiceFailures: SubappRuntimeDiagnosticUiServiceFailure[]
  uiServiceSettled: boolean
  uiSteps: SubappRuntimeDiagnosticUiResult[]
  job?: { status: "passed" | "failed" | "skipped"; code?: string; progressCount?: number; mode?: "temporary-scheduler" }
  eventJobs?: { status: "passed" | "failed"; count: number; code?: string }
  setupCases: SubappRuntimeDiagnosticCaseResult[]
  cases: SubappRuntimeDiagnosticCaseResult[]
}

const diagnosticStorageCapabilities: readonly SubappCapabilityName[] = ["storage.kv", "storage.records", "storage.blobs"]
const diagnosticStorageOperations = new Set([
  "storage.kv.get", "storage.kv.set", "storage.kv.delete", "storage.blobs.put", "storage.blobs.get", "storage.blobs.delete",
  "storage.records.get", "storage.records.put", "storage.records.list", "storage.records.query", "storage.records.batch", "storage.records.conditionalBatch", "storage.records.transaction", "storage.records.transactionAndEmit",
  "storage.transaction", "storage.transactionAndEmit", "storage.transaction.callback.version", "storage.transaction.callback.commit", "storage.transaction.callback.commitAndEmit", "storage.transaction.callback.query",
])

const isDiagnosticPath = (value: unknown): value is DiagnosticPath => Array.isArray(value) && value.length <= 16 && value.every(segment => typeof segment === "string" ? segment.length > 0 && segment.length <= 128 && !["__proto__", "prototype", "constructor"].includes(segment) : Number.isSafeInteger(segment) && segment >= 0 && segment <= 10_000)

const diagnosticPathValue = (value: unknown, segments: DiagnosticPath): unknown => {
  let current = value
  for (const segment of segments) {
    if (typeof current !== "object" || current === null || (Array.isArray(current) ? typeof segment !== "number" || segment >= current.length : typeof segment !== "string" || !Object.hasOwn(current, segment))) throw new SubappPackageError("诊断结果引用路径不存在。")
    current = (current as Record<string | number, unknown>)[segment]
  }
  return current
}

const diagnosticInput = (item: SubappRuntimeDiagnosticCase, saved: ReadonlyMap<string, unknown>): unknown => {
  let value: unknown = JSON.parse(JSON.stringify(item.input))
  for (const binding of item.bindings ?? []) {
    if (!saved.has(binding.from)) throw new SubappPackageError("诊断引用的前置结果不可用。")
    const replacement: unknown = JSON.parse(JSON.stringify(diagnosticPathValue(saved.get(binding.from), binding.sourcePath)))
    if (binding.targetPath.length === 0) value = replacement
    else {
      const parent = diagnosticPathValue(value, binding.targetPath.slice(0, -1))
      const key = binding.targetPath[binding.targetPath.length - 1]!
      if (typeof parent !== "object" || parent === null || (Array.isArray(parent) ? typeof key !== "number" || key >= parent.length : typeof key !== "string" || !Object.hasOwn(parent, key))) throw new SubappPackageError("诊断输入绑定路径不存在。")
      Object.defineProperty(parent, key, { value: replacement, enumerable: true, configurable: true, writable: true })
    }
    if (!isServiceJson(value)) throw new SubappPackageError("诊断绑定后的输入超过 JSON 限制。")
  }
  return value
}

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
export const runSubappRuntimeDiagnostic = async (input: { host: BrowserWindow; preload: string; manifest: SubappPackageManifest; directory: string; setupCases?: readonly SubappRuntimeDiagnosticCase[]; cases: readonly SubappRuntimeDiagnosticCase[]; uiSteps?: readonly SubappRuntimeDiagnosticUiStep[]; temporaryStorage?: boolean; networkFixtures?: readonly SubappRuntimeDiagnosticNetworkFixture[]; aiFixtures?: readonly SubappRuntimeDiagnosticAiFixture[]; jobInput?: Record<string, unknown>; jobBindings?: readonly DiagnosticBinding[] }): Promise<SubappRuntimeDiagnosticResult> => {
  if (input.manifest.externalUi !== undefined) throw new SubappPackageError("外部 UI 不支持离线运行诊断。")
  if ((input.uiSteps?.length ?? 0) > 8 || input.uiSteps?.some(step => typeof step !== "object" || step === null || !["fill", "click", "exists", "textIncludes"].includes(step.action) || typeof step.selector !== "string" || step.selector.length < 1 || step.selector.length > 256 || ((step.action === "fill" || step.action === "textIncludes") ? typeof step.value !== "string" || step.value.length > 512 || (step.action === "textIncludes" && step.value.length === 0) : step.value !== undefined))) throw new SubappPackageError("页面诊断最多八步，选择器或操作参数无效。")
  const allCases = [...(input.setupCases ?? []), ...input.cases]
  if (allCases.length > 4 || allCases.some(item => typeof item.method !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(item.method) || !isServiceJson(item.input) || (Object.hasOwn(item, "expected") && !isServiceJson(item.expected)) || (Object.hasOwn(item, "expectedSubset") && !isServiceJson(item.expectedSubset)) || (Object.hasOwn(item, "expectedError") && !["invalid_argument", "undeclared", "execution_failed"].includes(item.expectedError ?? "")) || ["expected", "expectedSubset", "expectedError"].filter(key => Object.hasOwn(item, key)).length > 1 || (Object.hasOwn(item, "expectedError") && item.saveAs !== undefined))) throw new SubappPackageError("诊断用例必须包含最多四个有限大小的 JSON 输入；预期结果和错误互斥，错误用例不能保存结果。")
  const names = new Set<string>()
  for (const item of allCases) {
    if (item.bindings !== undefined && (!Array.isArray(item.bindings) || item.bindings.length > 8 || item.bindings.some(binding => typeof binding !== "object" || binding === null || typeof binding.from !== "string" || !names.has(binding.from) || !isDiagnosticPath(binding.sourcePath) || !isDiagnosticPath(binding.targetPath)))) throw new SubappPackageError("诊断结果绑定必须引用先前命名的用例，并使用有限的安全路径。")
    if (item.saveAs !== undefined) {
      if (typeof item.saveAs !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(item.saveAs) || names.has(item.saveAs)) throw new SubappPackageError("诊断用例结果名称无效或重复。")
      names.add(item.saveAs)
    }
  }
  const setupNames = new Set((input.setupCases ?? []).flatMap(item => item.saveAs === undefined ? [] : [item.saveAs]))
  if (input.jobBindings !== undefined && (input.jobInput === undefined || !Array.isArray(input.jobBindings) || input.jobBindings.length > 8 || input.jobBindings.some(binding => typeof binding !== "object" || binding === null || typeof binding.from !== "string" || !setupNames.has(binding.from) || !isDiagnosticPath(binding.sourcePath) || !isDiagnosticPath(binding.targetPath)))) throw new SubappPackageError("诊断 Job 绑定必须引用先前的准备用例并使用有限的安全路径。")
  if (input.jobInput !== undefined && (typeof input.jobInput !== "object" || input.jobInput === null || Array.isArray(input.jobInput) || !isServiceJson(input.jobInput))) throw new SubappPackageError("诊断 Job 输入必须是有限大小的 JSON 对象。")
  const fixtures = new Map<string, { status: number; body: string; host: string; method: string }>()
  if ((input.networkFixtures?.length ?? 0) > 4) throw new SubappPackageError("网络诊断最多提供四个模拟响应。")
  for (const fixture of input.networkFixtures ?? []) {
    if (typeof fixture.url !== "string" || fixture.url.length > 2_048 || typeof fixture.method !== "string" || typeof fixture.body !== "string" || Buffer.byteLength(fixture.body, "utf8") > 65_536 || !Number.isInteger(fixture.status) || fixture.status < 200 || fixture.status > 599 || (fixture.status >= 300 && fixture.status < 400)) throw new SubappPackageError("网络诊断模拟响应无效。")
    let url: URL
    try { url = new URL(fixture.url) } catch { throw new SubappPackageError("网络诊断地址无效。") }
    const method = fixture.method.toUpperCase()
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "" || !/^[!#$%&'*+.^_`|~0-9A-Z-]{1,64}$/.test(method)) throw new SubappPackageError("网络诊断地址或方法无效。")
    url.hash = ""
    const key = `${method} ${url.href}`
    if (fixtures.has(key)) throw new SubappPackageError("网络诊断模拟响应不能重复。")
    fixtures.set(key, { status: fixture.status, body: fixture.body, host: url.hostname.toLowerCase(), method })
  }
  const aiFixtures = new Map<string, string>()
  if ((input.aiFixtures?.length ?? 0) > 4 || ((input.aiFixtures?.length ?? 0) > 0 && !input.manifest.capabilities.some(capability => capability.name === "ai.run"))) throw new SubappPackageError("AI 诊断最多提供四个模拟响应，且须在 manifest 中声明 ai.run。")
  for (const fixture of input.aiFixtures ?? []) {
    if (typeof fixture.sessionName !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(fixture.sessionName) || typeof fixture.profile !== "string" || !["analysis", "coding-readonly", "coding-workspace", "coding-git", "coding-networked", "automation"].includes(fixture.profile) || typeof fixture.prompt !== "string" || fixture.prompt.length === 0 || fixture.prompt.length > 32 * 1024 || typeof fixture.output !== "string" || Buffer.byteLength(fixture.output, "utf8") > 64 * 1024) throw new SubappPackageError("AI 诊断模拟响应无效。")
    const key = JSON.stringify([fixture.sessionName, fixture.profile, fixture.prompt])
    if (aiFixtures.has(key)) throw new SubappPackageError("AI 诊断模拟响应不能重复。")
    aiFixtures.set(key, fixture.output)
  }
  // Electron 内存 Session 不能显式销毁；限制总次数，避免不受控增长。
  if (diagnosticActive || diagnosticRuns >= 16) throw new SubappPackageError("当前进程的 Subapp 运行诊断正在使用或已达到次数上限。")
  diagnosticActive = true
  diagnosticRuns += 1
  const installationId = `diagnostic-${randomUUID()}`
  const now = Date.now()
  const capabilities = input.temporaryStorage === true ? diagnosticStorageCapabilities.filter(name => input.manifest.capabilities.some(capability => capability.name === name)) : []
  if (fixtures.size > 0) capabilities.push("network.fetch")
  const diagnosticAi = input.manifest.capabilities.some(capability => capability.name === "ai.run")
  if (diagnosticAi) capabilities.push("ai.run")
  if ((input.jobInput !== undefined || input.temporaryStorage === true) && input.manifest.capabilities.some(capability => capability.name === "jobs.manage")) capabilities.push("jobs.manage")
  const networkScopes = [...new Set([...fixtures.values()].flatMap(fixture => [`host:${fixture.host}`, `method:${fixture.method}`]))]
  const installation: SubappInstallation = {
    installationId, packageId: input.manifest.packageId, packageVersion: input.manifest.packageVersion,
    packageHash: "0".repeat(64), state: "starting", createdAt: now, updatedAt: now,
    grant: { installationId, packageId: input.manifest.packageId, packageVersion: input.manifest.packageVersion, grantedAt: now, capabilities, scopedCapabilities: networkScopes.length === 0 ? [] : [{ name: "network.fetch", scopes: networkScopes }] },
  }
  let deniedRequests = 0
  let fixtureRequests = 0
  let aiFixtureRequests = 0
  const usedNetworkFixtures = new Set<string>()
  const usedAiFixtures = new Set<string>()
  let runtime: ElectronSubappRuntime | undefined
  let diagnosticRoot: string | undefined
  let storage: SubappSdkBrokerDispatcher | undefined
  let scheduler: SubappJobScheduler | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let diagnosticReady = false
  let progressCount = 0
  let eventJobs: SubappRuntimeDiagnosticResult["eventJobs"]
  try {
    if (input.temporaryStorage === true || diagnosticAi || (input.jobInput !== undefined && capabilities.includes("jobs.manage"))) {
      // 数据和任务位于构建任务临时目录，不复用生产 installation 或审计数据。
      diagnosticRoot = await mkdtemp(path.join(path.dirname(input.directory), "diagnostic-data-"))
    }
    if (diagnosticRoot !== undefined && capabilities.includes("jobs.manage")) {
      const executor = createElectronSubappJobExecutor()
      scheduler = new SubappJobScheduler({
        dataRoot: diagnosticRoot, concurrency: 1, perInstallationConcurrency: 1, maxQueuedPerInstallation: 4, maxStoredSubappJobsPerInstallation: 4, maxAttempts: 1, maxRuntimeMs: 3_000,
        canExecute: async id => diagnosticReady && id === installationId,
        executor: { settlesCancellation: true, async execute(value, signal, reportProgress) {
          await executor.execute(value, signal, async progress => {
            if (progressCount >= 100) throw new SubappPackageError("诊断 Job progress 超过上限。")
            await reportProgress(progress)
            progressCount += 1
          })
        } },
      })
    }
    if ((input.temporaryStorage === true || diagnosticAi) && diagnosticRoot !== undefined) {
      const aiRun = aiFixtures.size === 0 ? undefined : async (request: { sessionName: string; profile: string; prompt: string; modelId?: string; signal?: AbortSignal }): Promise<{ output: string; chargedTokens: number }> => {
        request.signal?.throwIfAborted()
        if (request.modelId !== undefined && request.modelId !== "diagnostic-model") throw new SubappPackageError("AI 诊断只能使用模拟模型。")
        const key = JSON.stringify([request.sessionName, request.profile, request.prompt])
        const result = aiFixtures.get(key)
        if (result === undefined || aiFixtureRequests >= 32) throw new SubappPackageError("AI 诊断没有匹配的模拟响应或已达请求上限。")
        aiFixtureRequests += 1
        usedAiFixtures.add(key)
        return { output: result, chargedTokens: 0 }
      }
      storage = new SubappSdkBrokerDispatcher(diagnosticRoot, { id: "diagnostic", root: diagnosticRoot }, aiRun, undefined, scheduler === undefined ? undefined : {
        scheduler, canEnqueue: async id => diagnosticReady && id === installationId,
        canDeliver: async id => diagnosticReady && id === installationId,
      }, undefined, async () => aiFixtures.size === 0 ? { models: [] } : { models: [{ id: "diagnostic-model", name: "诊断模拟模型" }], modelId: "diagnostic-model" })
      if (input.temporaryStorage === true) {
        await storage.configureRecordModels(installationId, input.manifest.recordModels ?? [])
        storage.configureJobEvents(installationId, input.manifest.jobEvents ?? [])
        if (scheduler !== undefined) eventJobs = { status: "passed", count: 0 }
      }
    }
    runtime = new ElectronSubappRuntime({
      host: input.host, preload: input.preload, installation, packageRoot: input.directory,
      dispatcher: { async dispatch(request) {
        if (request.request.operation === "network.fetch") {
          request.signal?.throwIfAborted()
          const value = request.request.payload["url"]
          const requestedMethod = request.request.payload["method"]
          try {
            if (typeof value !== "string" || value.length > 2_048 || typeof requestedMethod !== "string") throw new Error()
            const url = new URL(value)
            url.hash = ""
            const method = requestedMethod.toUpperCase()
            const key = `${method} ${url.href}`
            const fixture = fixtures.get(key)
            if (fixture === undefined || fixtureRequests >= 32) throw new Error()
            fixtureRequests += 1
            usedNetworkFixtures.add(key)
            return { status: fixture.status, body: fixture.body }
          } catch {
            deniedRequests += 1
            throw new SubappPackageError("网络诊断没有匹配的已声明模拟响应。")
          }
        }
        if (storage !== undefined && ((input.temporaryStorage === true && diagnosticStorageOperations.has(request.request.operation)) || (input.temporaryStorage === true && (input.uiSteps?.length ?? 0) > 0 && ["jobs.get", "jobs.list"].includes(request.request.operation)) || (aiFixtures.size > 0 && request.request.operation === "ai.run") || (diagnosticAi && request.request.operation === "ai.models"))) {
          try { return await storage.dispatch(request) }
          catch (error) {
            if (error instanceof SubappPackageError || error instanceof StorageDeniedError || error instanceof StorageQuotaError || error instanceof SubappResourceQuotaError) deniedRequests += 1
            throw error
          }
        }
        deniedRequests += 1
        throw new SubappPackageError("运行诊断不授予该平台能力。")
      } },
      methods: input.manifest.service.methods ?? [], uiStorageWritesAllowed: false, allowedOrigins: new Set(), diagnostic: true, diagnosticUiCalls: (input.uiSteps?.length ?? 0) > 0,
    })
    const start = runtime.start()
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new SubappPackageError("Subapp 运行诊断启动超时。")), 8_000) })
    await Promise.race([start, timeout])
    if (timer !== undefined) clearTimeout(timer)
    diagnosticReady = true
    runtime.releaseDiagnosticUiCalls()
    const settleJobs = async (): Promise<boolean> => {
      if (scheduler === undefined) return true
      const deadline = Date.now() + 3_000
      const bounded = async <T>(work: Promise<T>, remaining: number): Promise<T | undefined> => {
        let limit: ReturnType<typeof setTimeout> | undefined
        try { return await Promise.race([work, new Promise<undefined>(resolve => { limit = setTimeout(() => resolve(undefined), remaining) })]) }
        finally { if (limit !== undefined) clearTimeout(limit) }
      }
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return false
        const pending = storage === undefined || input.temporaryStorage !== true ? 0 : await bounded(storage.flushPendingEvents(installationId), remaining)
        if (pending === undefined) return false
        const jobs = await scheduler.list({ installationId, limit: 5 })
        const events = jobs.filter(item => item.idempotencyNamespace === "outbox")
        if (events.length > 0 || pending > 0) eventJobs = { status: events.some(item => item.state === "failed" || item.state === "cancelled") ? "failed" : "passed", count: events.length }
        if (pending === 0 && jobs.every(item => item.state !== "queued" && item.state !== "running")) {
          const left = deadline - Date.now()
          if (left <= 0 || await bounded(scheduler.waitForRunning().then(() => true), left) !== true) return false
          const again = deadline - Date.now()
          if (again <= 0) return false
          const pendingAfterJobs = storage === undefined || input.temporaryStorage !== true ? 0 : await bounded(storage.flushPendingEvents(installationId), again)
          if (pendingAfterJobs === undefined) return false
          const afterJobs = await scheduler.list({ installationId, limit: 5 })
          if (pendingAfterJobs === 0 && afterJobs.every(item => item.state !== "queued" && item.state !== "running")) {
            const afterEvents = afterJobs.filter(item => item.idempotencyNamespace === "outbox")
            if (afterEvents.length > 0) eventJobs = { status: afterEvents.some(item => item.state === "failed" || item.state === "cancelled") ? "failed" : "passed", count: afterEvents.length }
            return eventJobs?.status !== "failed"
          }
        }
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))))
      }
    }
    const setupCases: SubappRuntimeDiagnosticResult["setupCases"] = []
    const saved = new Map<string, unknown>()
    const runCase = async (item: SubappRuntimeDiagnosticCase, index: number): Promise<SubappRuntimeDiagnosticCaseResult> => {
      let resolved: unknown
      try { resolved = diagnosticInput(item, saved) }
      catch { return { method: item.method, status: "failed", code: "invalid_binding", hint: "检查前置用例是否成功、结果及输入路径是否存在。" } }
      return await runtime!.diagnoseCase({ ...item, input: resolved }, index, value => { if (item.saveAs !== undefined) saved.set(item.saveAs, value) })
    }
    let uiServiceSettled = (input.uiSteps?.length ?? 0) === 0 || await runtime.waitForDiagnosticUiIdle()
    let setupIncomplete = !uiServiceSettled
    if (!setupIncomplete && (input.uiSteps?.length ?? 0) > 0 && !await settleJobs()) {
      eventJobs = { status: "failed", count: eventJobs?.count ?? 0, code: "event_job_failed_or_timeout" }
      setupIncomplete = true
    }
    for (const [index, item] of (input.setupCases ?? []).entries()) {
      const result = setupIncomplete ? { method: item.method, status: "skipped" as const, code: "setup_incomplete" } : await runCase(item, index)
      setupCases.push(result)
      if (result.status !== "passed") setupIncomplete = true
      else if (!await settleJobs()) { eventJobs = { status: "failed", count: eventJobs?.count ?? 0, code: "event_job_failed_or_timeout" }; setupIncomplete = true }
    }
    const uiSteps: SubappRuntimeDiagnosticUiResult[] = []
    let uiIncomplete = false
    for (const step of input.uiSteps ?? []) {
      const result = setupIncomplete || uiIncomplete ? { action: step.action, status: "skipped" as const, code: "previous_step_incomplete" } : await runtime.diagnoseUiStep(step)
      uiSteps.push(result)
      if (result.status !== "passed") uiIncomplete = true
    }
    if ((input.uiSteps?.length ?? 0) > 0 && !uiIncomplete && !setupIncomplete) {
      uiServiceSettled = await runtime.waitForDiagnosticUiIdle()
      runtime.closeDiagnosticUiCalls()
      if (uiServiceSettled) uiServiceSettled = await runtime.waitForDiagnosticUiIdle()
      if (!uiServiceSettled) uiIncomplete = true
      else if (!await settleJobs()) { eventJobs = { status: "failed", count: eventJobs?.count ?? 0, code: "event_job_failed_or_timeout" }; uiIncomplete = true }
    } else runtime.closeDiagnosticUiCalls()
    let job: SubappRuntimeDiagnosticResult["job"]
    let jobTimedOut = false
    let jobIncomplete = false
    if (input.jobInput !== undefined) {
      if (setupIncomplete || uiIncomplete) job = { status: "skipped", code: "setup_incomplete" }
      else if (!capabilities.includes("jobs.manage")) job = { status: "skipped", code: "capability_required" }
      else {
        if (diagnosticRoot === undefined) throw new SubappPackageError("无法创建诊断任务目录。")
        if (scheduler === undefined) throw new SubappPackageError("无法创建诊断调度器。")
        let jobPayload: unknown
        try { jobPayload = diagnosticInput({ method: "job", input: input.jobInput, bindings: input.jobBindings }, saved) }
        catch { jobPayload = undefined }
        if (typeof jobPayload !== "object" || jobPayload === null || Array.isArray(jobPayload) || !isServiceJson(jobPayload)) {
          job = { status: "failed", code: "invalid_binding" }
          jobIncomplete = true
        } else {
          const previousProgress = progressCount
          const submitted = await scheduler.enqueue({ installationId, trigger: "manual", origin: "subapp", input: jobPayload as Record<string, unknown> })
          const settled = await settleJobs()
          const result = await scheduler.get(submitted.jobId)
          if (!settled && (result?.state === "queued" || result?.state === "running")) {
            jobTimedOut = true
            diagnosticReady = false
            scheduler.beginShutdown()
            await runtime.stop()
            await scheduler.waitForRunning()
            job = { status: "failed", code: "timeout", progressCount: progressCount - previousProgress, mode: "temporary-scheduler" }
          } else {
            jobTimedOut = result?.error?.code === "job_timeout"
            job = result?.state === "succeeded" && settled ? { status: "passed", progressCount: progressCount - previousProgress, mode: "temporary-scheduler" } : { status: "failed", code: jobTimedOut ? "timeout" : "execution_failed", progressCount: progressCount - previousProgress, mode: "temporary-scheduler" }
          }
        }
      }
      jobIncomplete = job?.status !== "passed"
    }
    const cases: SubappRuntimeDiagnosticResult["cases"] = []
    for (let index = 0; index < input.cases.length; index += 1) {
      const item = input.cases[index]!
      const result = setupIncomplete || uiIncomplete ? { method: item.method, status: "skipped" as const, code: "setup_incomplete" } : jobTimedOut ? { method: item.method, status: "skipped" as const, code: "runtime_unavailable" } : jobIncomplete ? { method: item.method, status: "skipped" as const, code: "job_incomplete" } : await runCase(item, setupCases.length + index)
      cases.push(result)
      if (result.status === "passed" && !await settleJobs()) { eventJobs = { status: "failed", count: eventJobs?.count ?? 0, code: "event_job_failed_or_timeout" }; setupIncomplete = true }
    }
    return { startup: "loaded", consoleErrors: runtime.diagnosticConsoleErrors, consoleLocations: runtime.diagnosticConsoleLocations, deniedRequests, storageMode: input.temporaryStorage === true ? "temporary" : "denied", temporaryStorageCapabilities: capabilities.filter(capability => diagnosticStorageCapabilities.includes(capability)), networkMode: fixtures.size === 0 ? "denied" : "fixtures", networkFixturesUsed: usedNetworkFixtures.size, aiMode: aiFixtures.size === 0 ? "denied" : "fixtures", aiFixtureRequests, aiFixturesUsed: usedAiFixtures.size, uiServiceCalls: runtime.diagnosticUiServiceCalls, uiServiceErrors: runtime.diagnosticUiServiceErrors, uiServiceFailures: runtime.diagnosticUiServiceFailures, uiServiceSettled, uiSteps, ...(job === undefined ? {} : { job }), ...(eventJobs === undefined ? {} : { eventJobs }), setupCases, cases }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    diagnosticReady = false
    scheduler?.beginShutdown()
    try { await runtime?.stop() }
    finally {
      try { await scheduler?.waitForRunning() }
      finally {
        try { await storage?.close() }
        finally {
          try { if (diagnosticRoot !== undefined) await rm(diagnosticRoot, { recursive: true, force: true }) }
          finally { diagnosticActive = false }
        }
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
    "script-src 'self' 'unsafe-inline' http: https:",
    "style-src 'self' 'unsafe-inline' http: https:",
    "img-src 'self' data: blob: http: https:",
    "font-src 'self' data: http: https:",
    "media-src 'self' blob: http: https:",
    "connect-src 'self' http: https: ws: wss:",
    `frame-src ${frames.length === 0 ? "'none'" : frames.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self' http: https:",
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
  dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; uiStorageWritesAllowed?: boolean; jobId?: string; occurrenceId?: string; signal?: AbortSignal; onAiProgress?: (snapshot: ViewSnapshot) => void }): Promise<unknown>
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
  // 常驻 Service 使用默认 Session；仅为 Subapp Service 放行剪贴板，其余权限仍保持原有处理。
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(sdkSenders.has(contents.id) && isClipboardPermission(permission)))
  session.defaultSession.setPermissionCheckHandler((contents, permission) => contents !== null && sdkSenders.has(contents.id) && isClipboardPermission(permission))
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
    // 保留路径由宿主提供，应用包不能覆盖；只暴露固定的 UI 资源，不授予额外权限。
    if (relative.startsWith("__pi_host/")) {
      const file = relative === "__pi_host/chat/v1/chat.js" ? "chat.js" : relative === "__pi_host/chat/v1/chat.css" ? "chat.css" : undefined
      if (file === undefined || sharedChatDirectory === undefined) return new Response("not found", { status: 404 })
      try {
        const bytes = await readFile(path.join(sharedChatDirectory, file))
        return new Response(bytes, { headers: { "content-type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", "cache-control": "no-store" } })
      } catch { return new Response("not found", { status: 404 }) }
    }
    if (relative === "service/index.html") {
      return new Response("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; connect-src 'self' http: https: ws: wss:; object-src 'none'\"><script src=\"./index.js\"></script>", {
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
  readonly #diagnosticUiCalls: boolean
  #diagnosticUiServiceCalls = 0
  #diagnosticUiServiceErrors = 0
  readonly #diagnosticUiServiceFailures: SubappRuntimeDiagnosticUiServiceFailure[] = []
  #diagnosticUiClosed = false
  #releaseUiReady: () => void = () => {}
  readonly #uiReady = new Promise<void>(resolve => { this.#releaseUiReady = resolve })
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

  constructor(input: { host: BrowserWindow; preload: string; installation: SubappInstallation; packageRoot: string; dispatcher: SubappSdkDispatcher; methods: readonly SubappServiceMethod[]; uiStorageWritesAllowed: boolean; externalUi?: string; allowedOrigins: ReadonlySet<string>; onServiceCrash?: (installationId: string, message: string, runtime: SubappRuntimeHandle) => void; onUiClose?: (installationId: string) => void; diagnostic?: boolean; diagnosticUiCalls?: boolean }) {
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
    this.#diagnosticUiCalls = this.#diagnostic && input.diagnosticUiCalls === true
  }

  get diagnosticConsoleErrors(): number { return this.#diagnosticConsoleErrors }
  get diagnosticConsoleLocations(): { source: string; line: number }[] { return [...this.#diagnosticConsoleLocations] }
  get diagnosticUiServiceCalls(): number { return this.#diagnosticUiServiceCalls }
  get diagnosticUiServiceErrors(): number { return this.#diagnosticUiServiceErrors }
  get diagnosticUiServiceFailures(): SubappRuntimeDiagnosticUiServiceFailure[] { return [...this.#diagnosticUiServiceFailures] }
  releaseDiagnosticUiCalls(): void { this.#releaseUiReady() }
  closeDiagnosticUiCalls(): void { this.#diagnosticUiClosed = true }

  #recordDiagnosticUiServiceFailure(payload: Record<string, unknown>, code: string): void {
    this.#diagnosticUiServiceErrors += 1
    if (this.#diagnosticUiServiceFailures.length >= 8) return
    const method = payload["method"]
    const safeMethod = typeof method === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(method) ? method : undefined
    const safeCode = /^[a-z_]{1,32}$/.test(code) ? code : "runtime_unavailable"
    this.#diagnosticUiServiceFailures.push({ ...(safeMethod === undefined ? {} : { method: safeMethod }), code: safeCode })
  }

  async waitForDiagnosticUiIdle(): Promise<boolean> {
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && !this.#stopping) {
      await new Promise<void>(resolve => setTimeout(resolve, 25))
      const active = this.#activeServiceCall
      if (active === undefined) return true
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const settled = await Promise.race([active.done.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(1, deadline - Date.now())) })])
        if (!settled) return false
      } finally { if (timer !== undefined) clearTimeout(timer) }
    }
    return false
  }

  /** Fixed DOM operations only; the page stays in its sandbox and supplies no code to the host. */
  async diagnoseUiStep(step: SubappRuntimeDiagnosticUiStep): Promise<SubappRuntimeDiagnosticUiResult> {
    if (!this.#diagnosticUiCalls || this.#ui === undefined) throw new SubappPackageError("页面诊断尚未启用。")
    const contents = this.#ui.webContents
    const deadline = Date.now() + 3_000
    const code = `(() => {
      const step = ${JSON.stringify(step)};
      let node;
      try { node = document.querySelector(step.selector); } catch { return "invalid_selector"; }
      if (!node) return "missing";
      if (step.action === "exists") return "passed";
      if (step.action === "textIncludes") return (node.textContent || "").includes(step.value) ? "passed" : "missing";
      if (step.action === "fill") {
        if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) || node.disabled || node.readOnly || (node instanceof HTMLInputElement && ["file", "checkbox", "radio", "button", "submit", "reset", "hidden"].includes(node.type))) return "invalid_element";
        const proto = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(node, step.value);
        node.dispatchEvent(new Event("input", { bubbles: true }));
        node.dispatchEvent(new Event("change", { bubbles: true }));
        return "passed";
      }
      if (!(node instanceof HTMLElement) || node.matches(":disabled") || (node instanceof HTMLInputElement && node.type === "file")) return "invalid_element";
      node.click();
      return "passed";
    })()`
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0 || contents.isDestroyed()) return { action: step.action, status: "failed", code: "timeout" }
      let timer: ReturnType<typeof setTimeout> | undefined
      let result: unknown
      try {
        result = await Promise.race([
          contents.executeJavaScriptInIsolatedWorld(999, [{ code }]),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), remaining) }),
        ])
      } catch { return { action: step.action, status: "failed", code: "runtime_unavailable" } }
      finally { if (timer !== undefined) clearTimeout(timer) }
      if (result === "passed") return { action: step.action, status: "passed" }
      if (result !== "missing") return { action: step.action, status: "failed", code: result === "invalid_selector" || result === "invalid_element" ? result : "timeout" }
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))))
    }
  }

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

  async diagnoseCase(item: SubappRuntimeDiagnosticCase, index: number, capture?: (value: unknown) => void): Promise<SubappRuntimeDiagnosticResult["cases"][number]> {
    if (!this.#diagnostic || this.#ui === undefined) throw new SubappPackageError("运行诊断尚未启动。")
    const method = this.#methods.get(item.method)
    const missing = method?.requiredCapabilities.filter(capability => capability !== "network.fetch" && capability !== "network.directFetch" && !this.#installation.grant.capabilities.includes(capability)) ?? []
    if (missing.length > 0) return { method: item.method, status: "skipped", code: "capability_required", missingCapabilities: missing, hint: "检查 manifest 和 requiredCapabilities；临时诊断只提供所选存储、模拟网络及任务能力。" }
    const result = await this.#callService(this.#ui, { callId: String(index + 1), method: item.method, input: item.input, timeoutMs: 3_000 })
    if (!result.ok) {
      if (item.expectedError === result.code) return { method: item.method, status: "passed", code: result.code }
      if (item.expectedError !== undefined) return { method: item.method, status: "failed", code: result.code, hint: `预期错误码 ${item.expectedError}，实际错误码 ${result.code}。` }
      const hints: Record<string, string> = {
        undeclared: "在 manifest 中声明该方法并允许 UI 调用。",
        invalid_argument: "检查用例输入是否符合方法的 inputSchema。",
        invalid_result: "检查 Service 返回值是否符合 outputSchema 和 JSON 限制。",
        execution_failed: "检查方法注册、Service 实现及受限 SDK 请求。",
        timeout: "检查方法是否等待未完成的操作；诊断用例限时三秒。",
        denied: "检查方法授权和临时诊断支持的能力。",
        runtime_unavailable: "检查 Service 是否正常启动以及是否在调用中退出。",
      }
      return { method: item.method, status: "failed", code: result.code, ...(hints[result.code] === undefined ? {} : { hint: hints[result.code] }) }
    }
    if (item.expectedError !== undefined) return { method: item.method, status: "failed", code: "unexpected_success", hint: `预期错误码 ${item.expectedError}，但方法调用成功。` }
    const subset = Object.hasOwn(item, "expectedSubset")
    const hasExpected = Object.hasOwn(item, "expected")
    const mismatch = subset || hasExpected ? diagnosticMismatch(result.value, subset ? item.expectedSubset : item.expected, subset) : undefined
    if (mismatch !== undefined || (hasExpected && !isDeepStrictEqual(result.value, item.expected))) {
      const reasons = { value: "值或类型不同", missing_field: "缺少预期字段", extra_fields: "实际对象包含额外字段", array_length: "数组长度不同" } as const
      const location = mismatch === undefined ? "结果类型不同" : `${mismatch.path}：${reasons[mismatch.reason]}`
      return { method: item.method, status: "failed", code: "unexpected_result", hint: `${location}。检查 Service 返回结构和前置数据；时间、随机 ID 等动态字段可用 expectedSubset 省略。数组长度和顺序仍须匹配。` }
    }
    capture?.(result.value)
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
    isolatedSession.setPermissionRequestHandler((_contents, permission, callback) => callback(!this.#diagnostic && isClipboardPermission(permission)))
    isolatedSession.setPermissionCheckHandler((_contents, permission) => !this.#diagnostic && isClipboardPermission(permission))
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
        if (this.#diagnostic && !this.#diagnosticUiCalls) return serviceError("denied", "诊断期间 UI 不自动调用 Service。")
        if (source !== "ui" || this.#externalUi !== undefined) return serviceError("denied", "仅本地 UI 可以调用 Service。")
        if (this.#diagnostic && this.#diagnosticUiClosed) { this.#recordDiagnosticUiServiceFailure(request.payload, "denied"); return serviceError("denied", "页面诊断交互阶段已结束。") }
        if (this.#diagnostic && this.#diagnosticUiServiceCalls >= 16) { this.#recordDiagnosticUiServiceFailure(request.payload, "denied"); return serviceError("denied", "页面诊断的 Service 调用已达上限。") }
        if (this.#diagnostic) this.#diagnosticUiServiceCalls += 1
        if (this.#diagnostic) await this.#uiReady
        if (this.#stopping) return serviceError("runtime_unavailable", "Subapp Runtime 正在停止。")
        const requestedTimeout = request.payload["timeoutMs"]
        const timeoutMs = requestedTimeout === undefined ? 3_000 : typeof requestedTimeout === "number" && Number.isInteger(requestedTimeout) && requestedTimeout >= 1 && requestedTimeout <= 300_000 ? Math.min(requestedTimeout, 3_000) : requestedTimeout
        const result = await this.#callService(view, this.#diagnostic ? { ...request.payload, timeoutMs } : request.payload)
        if (this.#diagnostic && !result.ok) this.#recordDiagnosticUiServiceFailure(request.payload, result.code)
        return result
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
    })
    if (source === "service") view.webContents.once("render-process-gone", (_event, details) => {
      if (!this.#stopping && this.#service === view) this.#onServiceCrash?.(this.#installation.installationId, `Service Runtime 崩溃：${details.reason}`, this)
    })
  }

  async #callService(ui: WebContentsView, payload: Record<string, unknown>): Promise<ServiceCallResult> {
    const { callId, method, input, timeoutMs, aiProgress } = payload
    if (typeof callId !== "string" || !/^[0-9]{1,20}$/.test(callId) || typeof method !== "string") return serviceError("invalid_argument", "Service 调用参数无效。")
    const declaration = this.#methods.get(method)
    if (declaration === undefined || !declaration.allowedCallers.includes("ui")) return serviceError("undeclared", "Service 方法未声明或不允许 UI 调用。")
    if (aiProgress !== undefined && (aiProgress !== true || !declaration.requiredCapabilities.includes("ai.run"))) return serviceError("invalid_argument", "AI 进度仅可用于声明 ai.run 的 Service 方法。")
    const maxTimeout = declaration.requiredCapabilities.includes("ai.run") ? 300_000 : 30_000
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || typeof timeoutMs !== "number" || timeoutMs < 1 || timeoutMs > maxTimeout)) return serviceError("invalid_argument", `Service 调用超时必须为 1 至 ${maxTimeout} 毫秒。`)
    if (!isServiceJson(input) || !matchesServiceSchema(input, declaration.inputSchema)) return serviceError("invalid_argument", "Service 方法输入不符合声明。")
    if (declaration.requiredCapabilities.some(capability => capability !== "network.fetch" && capability !== "network.directFetch" && !this.#installation.grant.capabilities.includes(capability))) return serviceError("denied", "Service 方法所需能力未获授权。")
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
      rpcSession.setPermissionRequestHandler((_contents, permission, callback) => callback(!this.#diagnostic && isClipboardPermission(permission)))
      rpcSession.setPermissionCheckHandler((_contents, permission) => !this.#diagnostic && isClipboardPermission(permission))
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
        const onAiProgress = request.operation !== "ai.run" || aiProgress !== true ? undefined : (snapshot: ViewSnapshot): void => {
          if (cancellation !== undefined || this.#activeServiceCall !== record || ui.webContents.isDestroyed() || !isServiceJson(snapshot)) return
          try { ui.webContents.send("pi-subapp:ai-progress", { callId, snapshot }) } catch { /* UI 已关闭。 */ }
        }
        const pending = this.#dispatcher.dispatch({ installation, source: "service", request, uiStorageWritesAllowed: this.#uiStorageWritesAllowed, signal: controller.signal, onAiProgress })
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
    this.#releaseUiReady()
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
