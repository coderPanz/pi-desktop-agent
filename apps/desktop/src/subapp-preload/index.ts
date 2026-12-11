import { contextBridge, ipcRenderer } from "electron"

import type { SubappConditionalBatchResult, SubappJobStatus, SubappRecordCondition, SubappRecordEventTransactionResult, SubappRecordMutation, SubappRecordPage, SubappRecordQuery, SubappRecordTransactionAction, SubappRecordTransactionResult, SubappSdkOperation, SubappStorageEventTransactionResult, SubappStorageTransactionAction, SubappStorageTransactionCondition, SubappStorageTransactionResult, SubappTransactionalEvent, ViewSnapshot } from "@pi/shared-types"

import { runCallbackTransaction, runCallbackTransactionAndEmit } from "./callback-transaction.ts"

/** 仅此处可见 ipcRenderer；Subapp bundle 只能调用固定、版本化 SDK。 */
const invoke = async <T>(operation: SubappSdkOperation, payload: Record<string, unknown>): Promise<T> =>
  await ipcRenderer.invoke("pi-subapp:sdk", { operation, payload }) as T

type ToolHandler = (args: unknown) => Promise<{ output: string; structuredOutput: unknown }> | { output: string; structuredOutput: unknown }
type JobHandler = (input: Record<string, unknown>, job: { id: string; occurrenceId: string; reportProgress: (progress: { current: number; total?: number; message?: string }) => Promise<void>; isCancelled: () => boolean; onCancel: (listener: () => void) => () => void }) => Promise<void> | void
type ServiceHandler = (input: unknown, context: { isCancelled: () => boolean; onCancel: (listener: () => void) => () => void }) => Promise<unknown> | unknown
const toolHandlers = new Map<string, ToolHandler>()
ipcRenderer.on("pi-subapp:tool-request", (_event, request: { requestId: string; toolName: string; args: unknown }) => {
  const handler = toolHandlers.get(request.toolName)
  void Promise.resolve(handler?.(request.args)).then(
    result => ipcRenderer.invoke("pi-subapp:tool-result", { requestId: request.requestId, response: result === undefined ? { ok: false, code: "failed", message: "Subapp 未注册该 Tool。" } : { ok: true, ...result } }),
    error => ipcRenderer.invoke("pi-subapp:tool-result", { requestId: request.requestId, response: { ok: false, code: "failed", message: error instanceof Error ? error.message : "Subapp Tool 执行失败。" } }),
  )
})
const jobHandlers = new Map<string, JobHandler>()
const activeJobs = new Map<string, { cancelled: boolean; listeners: Set<() => void> }>()
ipcRenderer.on("pi-subapp:job-cancel", (_event, request: { jobId: string; executionId: string }) => {
  const state = activeJobs.get(request.executionId)
  if (state === undefined || state.cancelled) return
  state.cancelled = true
  for (const listener of state.listeners) { try { listener() } catch { /* 单个回调不能阻止其他回调。 */ } }
  state.listeners.clear()
})
ipcRenderer.on("pi-subapp:job-request", (_event, request: { jobId: string; executionId: string; occurrenceId?: string; input: Record<string, unknown> }) => {
  const handler = jobHandlers.get("default")
  const state = { cancelled: false, listeners: new Set<() => void>() }
  activeJobs.set(request.executionId, state)
  const job = {
    id: request.jobId,
    occurrenceId: request.occurrenceId ?? request.jobId,
    reportProgress: async (progress: { current: number; total?: number; message?: string }): Promise<void> => await ipcRenderer.invoke("pi-subapp:job-progress", { jobId: request.jobId, executionId: request.executionId, progress }),
    isCancelled: (): boolean => state.cancelled,
    onCancel: (listener: () => void): (() => void) => {
      if (state.cancelled) { listener(); return () => {} }
      state.listeners.add(listener)
      return () => { state.listeners.delete(listener) }
    },
  }
  void Promise.resolve().then(async () => await handler?.(request.input, job)).then(
    () => ipcRenderer.invoke("pi-subapp:job-result", { jobId: request.jobId, executionId: request.executionId, ok: handler !== undefined }),
    error => ipcRenderer.invoke("pi-subapp:job-result", { jobId: request.jobId, executionId: request.executionId, ok: false, message: error instanceof Error ? error.message : "Subapp Job 执行失败。" }),
  ).catch(() => {}).finally(() => { activeJobs.delete(request.executionId); state.listeners.clear() })
})

const serviceHandlers = new Map<string, ServiceHandler>()
const activeServiceCalls = new Map<string, { cancelled: boolean; listeners: Set<() => void> }>()
ipcRenderer.on("pi-subapp:service-cancel", (_event, request: { requestId: string }) => {
  const state = activeServiceCalls.get(request.requestId)
  if (state === undefined || state.cancelled) return
  state.cancelled = true
  for (const listener of state.listeners) { try { listener() } catch { /* 单个回调不能阻止其他回调。 */ } }
  state.listeners.clear()
})
ipcRenderer.on("pi-subapp:service-request", (_event, request: { requestId: string; method: string; input: unknown }) => {
  const handler = serviceHandlers.get(request.method)
  const state = { cancelled: false, listeners: new Set<() => void>() }
  activeServiceCalls.set(request.requestId, state)
  const context = {
    isCancelled: (): boolean => state.cancelled,
    onCancel: (listener: () => void): (() => void) => {
      if (state.cancelled) { listener(); return () => {} }
      state.listeners.add(listener)
      return () => { state.listeners.delete(listener) }
    },
  }
  void Promise.resolve().then(async () => {
    if (handler === undefined) return await ipcRenderer.invoke("pi-subapp:service-result", { requestId: request.requestId, ok: false, message: "Service 未注册该方法。" })
    const value = await handler(request.input, context)
    return await ipcRenderer.invoke("pi-subapp:service-result", { requestId: request.requestId, ok: true, value })
  }).catch(async () => await ipcRenderer.invoke("pi-subapp:service-result", { requestId: request.requestId, ok: false, message: "Service 方法执行失败。" }).catch(() => {}))
    .finally(() => { activeServiceCalls.delete(request.requestId); state.listeners.clear() })
})

// 拖放可携带本机 File 内容；没有显式 Host capability 的 Subapp 一律不能接收它。
for (const type of ["dragenter", "dragover", "drop"] as const)
  window.addEventListener(type, event => { event.preventDefault(); event.stopImmediatePropagation() }, true)

const lifecycleListeners = new Set<(event: { type: "shown" | "hidden" }) => void>()
const themeListeners = new Set<(theme: "light" | "dark") => void>()
const aiProgressListeners = new Map<string, (snapshot: ViewSnapshot) => void>()
ipcRenderer.on("pi-subapp:ai-progress", (_event, value: { callId?: unknown; snapshot?: ViewSnapshot }) => {
  if (typeof value?.callId !== "string" || value.snapshot === undefined) return
  try { aiProgressListeners.get(value.callId)?.(value.snapshot) } catch { /* 应用回调不能中断 IPC。 */ }
})
ipcRenderer.on("pi-subapp:lifecycle", (_event, value: unknown) => {
  if (typeof value !== "object" || value === null || ((value as { type?: unknown }).type !== "shown" && (value as { type?: unknown }).type !== "hidden")) return
  for (const listener of lifecycleListeners) listener(value as { type: "shown" | "hidden" })
})
ipcRenderer.on("pi-subapp:theme", (_event, value: unknown) => {
  if (value !== "light" && value !== "dark") return
  for (const listener of themeListeners) listener(value)
})

const features = new Set(["storage.kv", "storage.kv.delete", "storage.transaction", "storage.transactionAndEmit", "storage.transaction.callback", "storage.transaction.callback.query", "storage.transaction.callback.emit", "storage.records", "storage.records.get", "storage.records.query", "storage.records.query.numeric-range", "storage.records.batch", "storage.records.conditionalBatch", "storage.records.transaction", "storage.records.transactionAndEmit", "storage.records.models", "storage.records.models.indexes", "storage.blobs", "workspace", "network.fetch", "system.lifecycle", "system.theme", "tools", "jobs", "jobs.manage", "jobs.schedule", "jobs.scheduleRecurring", "jobs.emitEvent", "jobs.idempotency", "jobs.list", "jobs.delete", "ai.run", "ai.run.outputSchema", "ai.models", "ai.run.modelId", "service.call", "service.call.aiProgress", "service.call.aiLong"])
let nextServiceCall = 0
const api = Object.freeze({
  apiVersion: 1,
  supports: (feature: string): boolean => features.has(feature),
  storage: Object.freeze({
    get: async (key: string): Promise<unknown> => await invoke("storage.kv.get", { key }),
    set: async (key: string, value: unknown): Promise<void> => await invoke("storage.kv.set", { key, value }),
    delete: async (key: string): Promise<boolean> => await invoke("storage.kv.delete", { key }),
    transaction: async (actions: readonly SubappStorageTransactionAction[], conditions: readonly SubappStorageTransactionCondition[] = []): Promise<SubappStorageTransactionResult> => await invoke("storage.transaction", { actions, conditions }),
    transactionAndEmit: async (actions: readonly SubappStorageTransactionAction[], event: SubappTransactionalEvent, conditions: readonly SubappStorageTransactionCondition[] = []): Promise<SubappStorageEventTransactionResult> => await invoke("storage.transactionAndEmit", { actions, conditions, event }),
    runTransaction: async <T>(callback: Parameters<typeof runCallbackTransaction<T>>[1]): Promise<Awaited<ReturnType<typeof runCallbackTransaction<T>>>> => await runCallbackTransaction(invoke, callback),
    runTransactionAndEmit: async (callback: Parameters<typeof runCallbackTransactionAndEmit>[1]): Promise<Awaited<ReturnType<typeof runCallbackTransactionAndEmit>>> => await runCallbackTransactionAndEmit(invoke, callback),
    records: Object.freeze({
      get: async (collection: string, key: string): Promise<{ key: string; value: unknown } | undefined> => await invoke("storage.records.get", { collection, key }),
      put: async (collection: string, key: string, value: unknown): Promise<void> => await invoke("storage.records.put", { collection, key, value }),
      list: async (collection: string): Promise<readonly { key: string; value: unknown }[]> => await invoke("storage.records.list", { collection }),
      query: async (collection: string, options: SubappRecordQuery = {}): Promise<SubappRecordPage> => await invoke("storage.records.query", { collection, options }),
      batch: async (operations: readonly SubappRecordMutation[]): Promise<void> => await invoke("storage.records.batch", { operations }),
      conditionalBatch: async (conditions: readonly SubappRecordCondition[], operations: readonly SubappRecordMutation[]): Promise<SubappConditionalBatchResult> => await invoke("storage.records.conditionalBatch", { conditions, operations }),
      transaction: async (actions: readonly SubappRecordTransactionAction[], conditions: readonly SubappRecordCondition[] = []): Promise<SubappRecordTransactionResult> => await invoke("storage.records.transaction", { actions, conditions }),
      transactionAndEmit: async (actions: readonly SubappRecordTransactionAction[], event: SubappTransactionalEvent, conditions: readonly SubappRecordCondition[] = []): Promise<SubappRecordEventTransactionResult> => await invoke("storage.records.transactionAndEmit", { actions, conditions, event }),
    }),
    blobs: Object.freeze({
      put: async (bytes: Uint8Array): Promise<{ id: string; bytes: number }> => await invoke("storage.blobs.put", { bytes }),
      get: async (id: string): Promise<Uint8Array | undefined> => await invoke("storage.blobs.get", { id }),
      delete: async (id: string): Promise<boolean> => await invoke("storage.blobs.delete", { id }),
    }),
  }),
  workspace: Object.freeze({
    readText: async (path: string): Promise<string> => await invoke("workspace.read", { path }),
    list: async (path = "."): Promise<readonly string[]> => await invoke("workspace.list", { path }),
  }),
  system: Object.freeze({
    notify: async (title: string, body: string): Promise<void> => await invoke("system.notify", { title, body }),
    onLifecycle: (listener: (event: { type: "shown" | "hidden" }) => void): (() => void) => { lifecycleListeners.add(listener); return () => lifecycleListeners.delete(listener) },
    onTheme: (listener: (theme: "light" | "dark") => void): (() => void) => { themeListeners.add(listener); return () => themeListeners.delete(listener) },
  }),
  network: Object.freeze({ fetch: async (url: string, method = "GET"): Promise<unknown> => await invoke("network.fetch", { url, method }) }),
  ai: Object.freeze({
    models: async (): Promise<{ models: readonly { id: string; name: string }[]; modelId?: string }> => await invoke("ai.models", {}),
    run: async (sessionName: string, profile: string, prompt: string, options?: { outputSchema?: Record<string, unknown>; modelId?: string }): Promise<{ output: string }> => await invoke("ai.run", { sessionName, profile, prompt, ...(options?.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }), ...(options?.modelId === undefined ? {} : { modelId: options.modelId }) }),
  }),
  tools: Object.freeze({ handle: (name: string, handler: ToolHandler): void => { if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error("Subapp Tool 名称无效。"); if (toolHandlers.has(name)) throw new Error("Subapp Tool 已注册。"); toolHandlers.set(name, handler) } }),
  jobs: Object.freeze({
    handle: (handler: JobHandler): void => { if (jobHandlers.has("default")) throw new Error("Subapp Job Handler 已注册。"); jobHandlers.set("default", handler) },
    enqueue: async (input: Record<string, unknown> = {}, options: { idempotencyKey?: string } = {}): Promise<{ jobId: string }> => await invoke("jobs.enqueue", { input, idempotencyKey: options.idempotencyKey }),
    schedule: async (input: Record<string, unknown>, scheduledAt: number, options: { idempotencyKey?: string } = {}): Promise<{ jobId: string }> => await invoke("jobs.schedule", { input, scheduledAt, idempotencyKey: options.idempotencyKey }),
    scheduleRecurring: async (input: Record<string, unknown>, scheduledAt: number, repeatEveryMs: number, options: { idempotencyKey?: string } = {}): Promise<{ jobId: string }> => await invoke("jobs.scheduleRecurring", { input, scheduledAt, repeatEveryMs, idempotencyKey: options.idempotencyKey }),
    emitEvent: async (name: string, data: Record<string, unknown>, eventId: string): Promise<{ jobId: string }> => await invoke("jobs.emitEvent", { name, data, eventId }),
    get: async (jobId: string): Promise<SubappJobStatus> => await invoke("jobs.get", { jobId }),
    list: async (): Promise<readonly SubappJobStatus[]> => await invoke("jobs.list", {}),
    cancel: async (jobId: string): Promise<void> => await invoke("jobs.cancel", { jobId }),
    delete: async (jobId: string): Promise<void> => await invoke("jobs.delete", { jobId }),
  }),
  service: Object.freeze({
    handle: (name: string, handler: ServiceHandler): void => {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || typeof handler !== "function") throw new Error("Subapp Service 方法无效。")
      if (serviceHandlers.has(name)) throw new Error("Subapp Service 方法已注册。")
      serviceHandlers.set(name, handler)
    },
    start: (method: string, input: unknown, timeoutMs?: number, onProgress?: (snapshot: ViewSnapshot) => void): { result: Promise<unknown>; cancel: () => void } => {
      const callId = String(++nextServiceCall)
      if (onProgress !== undefined) aiProgressListeners.set(callId, onProgress)
      const cancel = (): void => { void ipcRenderer.invoke("pi-subapp:service-cancel", { callId }).catch(() => {}) }
      const result = (async () => {
        try {
          const response = await invoke<{ ok: true; value: unknown } | { ok: false; code: string; message: string }>("service.call", { callId, method, input, timeoutMs, ...(onProgress === undefined ? {} : { aiProgress: true }) })
          if (!response.ok) throw new Error(`${response.code}: ${response.message}`)
          return response.value
        } finally { aiProgressListeners.delete(callId) }
      })()
      return { result, cancel }
    },
  }),
})

// AbortSignal 不能直接跨 contextBridge；监听器留在页面世界，桥接只接收取消函数。
contextBridge.exposeInMainWorld("__piSubappBridge", api)
contextBridge.executeInMainWorld({ func: () => {
  const bridge = (globalThis as unknown as { __piSubappBridge: typeof api }).__piSubappBridge
  const serviceError = (message: string): Error & { code: string } => {
    const error = new Error(message) as Error & { code: string }
    error.name = "SubappServiceError"
    error.code = /^([a-z_]+):/.exec(message)?.[1] ?? "runtime_unavailable"
    return error
  }
  const service = Object.freeze({
    handle: bridge.service.handle,
    call: async (method: string, input: unknown, options: { timeoutMs?: number; signal?: AbortSignal; onProgress?: (snapshot: ViewSnapshot) => void } = {}): Promise<unknown> => {
      const signal = options.signal
      if (signal?.aborted) throw serviceError("cancelled: Service 调用已取消。")
      const pending = bridge.service.start(method, input, options.timeoutMs, options.onProgress)
      signal?.addEventListener("abort", pending.cancel, { once: true })
      if (signal?.aborted) pending.cancel()
      try { return await pending.result }
      catch (error) { throw serviceError(error instanceof Error ? error.message : String(error)) }
      finally { signal?.removeEventListener("abort", pending.cancel) }
    },
  })
  Object.defineProperty(globalThis, "piSubapp", { value: Object.freeze({ ...bridge, service }), writable: false, configurable: false })
} })
