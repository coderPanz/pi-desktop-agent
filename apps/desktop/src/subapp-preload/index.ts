import { contextBridge, ipcRenderer } from "electron"

import type { SubappSdkOperation } from "@pi/shared-types"

/** 仅此处可见 ipcRenderer；Subapp bundle 只能调用固定、版本化 SDK。 */
const invoke = async <T>(operation: SubappSdkOperation, payload: Record<string, unknown>): Promise<T> =>
  await ipcRenderer.invoke("pi-subapp:sdk", { operation, payload }) as T

type ToolHandler = (args: unknown) => Promise<{ output: string; structuredOutput: unknown }> | { output: string; structuredOutput: unknown }
const toolHandlers = new Map<string, ToolHandler>()
ipcRenderer.on("pi-subapp:tool-request", (_event, request: { requestId: string; toolName: string; args: unknown }) => {
  const handler = toolHandlers.get(request.toolName)
  void Promise.resolve(handler?.(request.args)).then(
    result => ipcRenderer.invoke("pi-subapp:tool-result", { requestId: request.requestId, response: result === undefined ? { ok: false, code: "failed", message: "Subapp 未注册该 Tool。" } : { ok: true, ...result } }),
    error => ipcRenderer.invoke("pi-subapp:tool-result", { requestId: request.requestId, response: { ok: false, code: "failed", message: error instanceof Error ? error.message : "Subapp Tool 执行失败。" } }),
  )
})

const api = Object.freeze({
  apiVersion: 1,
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
  system: Object.freeze({ notify: async (title: string, body: string): Promise<void> => await invoke("system.notify", { title, body }) }),
  network: Object.freeze({ fetch: async (url: string, method = "GET"): Promise<unknown> => await invoke("network.fetch", { url, method }) }),
  ai: Object.freeze({ run: async (sessionName: string, profile: string, prompt: string): Promise<{ output: string }> => await invoke("ai.run", { sessionName, profile, prompt }) }),
  tools: Object.freeze({ handle: (name: string, handler: ToolHandler): void => { if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error("Subapp Tool 名称无效。"); if (toolHandlers.has(name)) throw new Error("Subapp Tool 已注册。"); toolHandlers.set(name, handler) } }),
})

contextBridge.exposeInMainWorld("piSubapp", api)
