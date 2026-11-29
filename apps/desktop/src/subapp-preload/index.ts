import { contextBridge, ipcRenderer } from "electron"

/**
 * Subapp 专用 preload。不要复用主窗口的 window.pi；这里只暴露版本化 Public SDK 的最小生命周期面。
 * M2 会在此基础上增加经 Capability Broker 验证的 workspace / storage / network 方法。
 */
const api = Object.freeze({
  apiVersion: 1,
  runtime: Object.freeze({
    ready: (): Promise<{ accepted: boolean }> => ipcRenderer.invoke("pi-subapp:runtime-ready"),
  }),
})

contextBridge.exposeInMainWorld("piSubapp", api)
