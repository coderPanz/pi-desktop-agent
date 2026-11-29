import { contextBridge, ipcRenderer } from "electron"

import type { SubappSdkOperation } from "@pi/shared-types"

/** 仅此处可见 ipcRenderer；Subapp bundle 只能调用固定、版本化 SDK。 */
const invoke = async <T>(operation: SubappSdkOperation, payload: Record<string, unknown>): Promise<T> =>
  await ipcRenderer.invoke("pi-subapp:sdk", { operation, payload }) as T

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
})

contextBridge.exposeInMainWorld("piSubapp", api)
