import { contextBridge, ipcRenderer } from "electron"

import type { SubappSdkOperation } from "@pi/shared-types"

/** 仅此处可见 ipcRenderer；Subapp bundle 只能调用固定、版本化 SDK。 */
const invoke = async <T>(operation: SubappSdkOperation, payload: Record<string, unknown>): Promise<T> =>
  await ipcRenderer.invoke("pi-subapp:sdk", { operation, payload }) as T

type ToolHandler = (args: unknown) => Promise<{ output: string; structuredOutput: unknown }> | { output: string; structuredOutput: unknown }
type JobHandler = (input: Record<string, unknown>, job: { reportProgress: (progress: { current: number; total?: number; message?: string }) => Promise<void> }) => Promise<void> | void
const toolHandlers = new Map<string, ToolHandler>()
ipcRenderer.on("pi-subapp:tool-request", (_event, request: { requestId: string; toolName: string; args: unknown }) => {
  const handler = toolHandlers.get(request.toolName)
  void Promise.resolve(handler?.(request.args)).then(
    result => ipcRenderer.invoke("pi-subapp:tool-result", { requestId: request.requestId, response: result === undefined ? { ok: false, code: "failed", message: "Subapp 未注册该 Tool。" } : { ok: true, ...result } }),
    error => ipcRenderer.invoke("pi-subapp:tool-result", { requestId: request.requestId, response: { ok: false, code: "failed", message: error instanceof Error ? error.message : "Subapp Tool 执行失败。" } }),
  )
})
const jobHandlers = new Map<string, JobHandler>()
ipcRenderer.on("pi-subapp:job-request", (_event, request: { jobId: string; input: Record<string, unknown> }) => {
  const handler = jobHandlers.get("default")
  const job = { reportProgress: async (progress: { current: number; total?: number; message?: string }): Promise<void> => await ipcRenderer.invoke("pi-subapp:job-progress", { jobId: request.jobId, progress }) }
  void Promise.resolve(handler?.(request.input, job)).then(
    () => ipcRenderer.invoke("pi-subapp:job-result", { jobId: request.jobId, ok: handler !== undefined }),
    error => ipcRenderer.invoke("pi-subapp:job-result", { jobId: request.jobId, ok: false, message: error instanceof Error ? error.message : "Subapp Job 执行失败。" }),
  )
})

// 拖放可携带本机 File 内容；没有显式 Host capability 的 Subapp 一律不能接收它。
for (const type of ["dragenter", "dragover", "drop"] as const)
  window.addEventListener(type, event => { event.preventDefault(); event.stopImmediatePropagation() }, true)

const lifecycleListeners = new Set<(event: { type: "shown" | "hidden" }) => void>()
const themeListeners = new Set<(theme: "light" | "dark") => void>()
ipcRenderer.on("pi-subapp:lifecycle", (_event, value: unknown) => {
  if (typeof value !== "object" || value === null || ((value as { type?: unknown }).type !== "shown" && (value as { type?: unknown }).type !== "hidden")) return
  for (const listener of lifecycleListeners) listener(value as { type: "shown" | "hidden" })
})
ipcRenderer.on("pi-subapp:theme", (_event, value: unknown) => {
  if (value !== "light" && value !== "dark") return
  for (const listener of themeListeners) listener(value)
})

const features = new Set(["storage.kv", "storage.records", "storage.blobs", "workspace", "network.fetch", "system.lifecycle", "system.theme", "tools", "jobs", "ai.run"])
const api = Object.freeze({
  apiVersion: 1,
  supports: (feature: string): boolean => features.has(feature),
  storage: Object.freeze({
    get: async (key: string): Promise<unknown> => await invoke("storage.kv.get", { key }),
    set: async (key: string, value: unknown): Promise<void> => await invoke("storage.kv.set", { key, value }),
    records: Object.freeze({
      put: async (collection: string, key: string, value: unknown): Promise<void> => await invoke("storage.records.put", { collection, key, value }),
      list: async (collection: string): Promise<readonly { key: string; value: unknown }[]> => await invoke("storage.records.list", { collection }),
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
  ai: Object.freeze({ run: async (sessionName: string, profile: string, prompt: string): Promise<{ output: string }> => await invoke("ai.run", { sessionName, profile, prompt }) }),
  tools: Object.freeze({ handle: (name: string, handler: ToolHandler): void => { if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error("Subapp Tool 名称无效。"); if (toolHandlers.has(name)) throw new Error("Subapp Tool 已注册。"); toolHandlers.set(name, handler) } }),
  jobs: Object.freeze({ handle: (handler: JobHandler): void => { if (jobHandlers.has("default")) throw new Error("Subapp Job Handler 已注册。"); jobHandlers.set("default", handler) } }),
})

contextBridge.exposeInMainWorld("piSubapp", api)
