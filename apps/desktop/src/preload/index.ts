/**
 * 预加载脚本：通信桥-用于渲染进程与主进程通信
 */


/** 1. `contextBridge`：安全桥，用来把 Electron 能力暴露给页面的 window 对象，隔离渲染层和 Node 环境，是官方推荐的安全方案，禁止直接把 `ipcRenderer` 整个挂到 window 上
2. `ipcRenderer`：渲染进程侧的 IPC 通道，用来和主进程通信（发消息、监听主进程返回）
*/
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron"

// IPC_INVOKE_CHANNEL：“pi:invoke”
import { IPC_INVOKE_CHANNEL, PUSH_CHANNELS } from "@pi/shared-types"
import type { BridgeInvoke, BridgeSubscribe, BrowserHostBridge, BrowserState, PiBridge, SubappHostBridge } from "@pi/shared-types"

// 渲染进程发起调用、等待主进程返回结果，返回 Promise
const invoke: BridgeInvoke = async (channel, request) => await ipcRenderer.invoke(IPC_INVOKE_CHANNEL, channel, request)

/**
 * 主进程主动往渲染进程推消息
 * @param channel 通道名
 * @param listener 监听器
 * @returns 取消订阅
 */
const subscribe: BridgeSubscribe = (channel, listener) => {
  if (!PUSH_CHANNELS.includes(channel)) throw new Error(`未知推送通道：${String(channel)}`)
  
  const handler = (_event: unknown, payload: unknown): void => listener(payload as never)
  
  // 渲染进程订阅并执行
  ipcRenderer.on(channel, handler)

  // 取消订阅
  return () => ipcRenderer.removeListener(channel, handler)
  
}

const subapps: SubappHostBridge = Object.freeze({
  getInstallReview: async candidateId => await ipcRenderer.invoke("pi:subapps:get-install-review", candidateId),
  confirmInstall: async request => await ipcRenderer.invoke("pi:subapps:confirm-install", request),
  confirmUpgrade: async request => await ipcRenderer.invoke("pi:subapps:confirm-upgrade", request),
  canRotateLocalSigning: async () => await ipcRenderer.invoke("pi:subapps:can-rotate-local-signing"),
  rotateLocalSigning: async () => await ipcRenderer.invoke("pi:subapps:rotate-local-signing"),
  listInstallations: async () => await ipcRenderer.invoke("pi:subapps:list-installations"),
  renameInstallation: async (installationId, name) => await ipcRenderer.invoke("pi:subapps:rename-installation", installationId, name),
  setAiModel: async (installationId, modelId) => await ipcRenderer.invoke("pi:subapps:set-ai-model", installationId, modelId),
  openUi: async installationId => await ipcRenderer.invoke("pi:subapps:open-ui", installationId),
  closeUi: async installationId => await ipcRenderer.invoke("pi:subapps:close-ui", installationId),
  closeActiveUi: async () => await ipcRenderer.invoke("pi:subapps:close-active-ui"),
  reloadUi: async installationId => await ipcRenderer.invoke("pi:subapps:reload-ui", installationId),
  setWorkspaceSidebarCollapsed: async collapsed => await ipcRenderer.invoke("pi:subapps:set-sidebar-collapsed", collapsed),
  disableInstallation: async installationId => await ipcRenderer.invoke("pi:subapps:disable", installationId),
  enableInstallation: async installationId => await ipcRenderer.invoke("pi:subapps:enable", installationId),
  uninstallInstallation: async installationId => await ipcRenderer.invoke("pi:subapps:uninstall", installationId),
  revokeCapabilities: async (installationId, capabilities) => await ipcRenderer.invoke("pi:subapps:revoke-capabilities", installationId, capabilities),
  listDiagnostics: async (kind, installationId) => await ipcRenderer.invoke("pi:subapps:list-diagnostics", kind, installationId),
  listJobs: async installationId => await ipcRenderer.invoke("pi:subapps:list-jobs", installationId),
  cancelJob: async jobId => await ipcRenderer.invoke("pi:subapps:cancel-job", jobId),
  clearCompletedJobs: async installationId => await ipcRenderer.invoke("pi:subapps:clear-completed-jobs", installationId),
  onInstallCandidate: listener => {
    const handler = (_event: IpcRendererEvent, candidateId: unknown): void => { if (typeof candidateId === "string") listener(candidateId) }
    ipcRenderer.on("pi:subapps:install-candidate", handler)
    return () => ipcRenderer.removeListener("pi:subapps:install-candidate", handler)
  },
  onUiClosed: listener => {
    const handler = (_event: IpcRendererEvent, installationId: unknown): void => { if (typeof installationId === "string") listener(installationId) }
    ipcRenderer.on("pi:subapps:ui-closed", handler)
    return () => ipcRenderer.removeListener("pi:subapps:ui-closed", handler)
  },
})

const browser: BrowserHostBridge = Object.freeze({
  open: async url => await ipcRenderer.invoke("pi:browser:open", url),
  navigate: async url => await ipcRenderer.invoke("pi:browser:navigate", url),
  back: async () => await ipcRenderer.invoke("pi:browser:back"),
  forward: async () => await ipcRenderer.invoke("pi:browser:forward"),
  reload: async () => await ipcRenderer.invoke("pi:browser:reload"),
  setBounds: async bounds => await ipcRenderer.invoke("pi:browser:set-bounds", bounds),
  close: async () => await ipcRenderer.invoke("pi:browser:close"),
  onState: listener => {
    const handler = (_event: IpcRendererEvent, state: BrowserState): void => listener(state)
    ipcRenderer.on("pi:browser:state", handler)
    return () => ipcRenderer.removeListener("pi:browser:state", handler)
  },
})

const api: PiBridge & { debug: { ping(): string } } = {
  invoke,
  subscribe,
  subapps,
  browser,
  // 渲染进程是否真的拿到桥：占位页与自测用它确认。
  debug: { ping: () => "pong" },
}

// 把封装好的 `api` 对象，挂载到全局 `window.pi` 上，让隔离的渲染页面（Vue/React/ 原生页面）安全调用
contextBridge.exposeInMainWorld("pi", api)
