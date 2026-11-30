import path from "node:path"
import { readFile } from "node:fs/promises"

import { ipcMain, nativeTheme, protocol, session, WebContentsView } from "electron"
import type { BrowserWindow, WebContents } from "electron"
import type { SubappInstallation, SubappSdkRequest } from "@pi/shared-types"
import type { SubappJobExecutor } from "./job-scheduler.ts"
import type { SubappToolRpc, SubappToolRpcResponse } from "./extension-proxy.ts"

import type { SubappRuntimeFactory, SubappRuntimeHandle } from "./runtime-manager.ts"
import { SubappPackageError } from "./package-store.ts"

const scheme = "pi-subapp"
const packageRoots = new Map<string, string>()
let protocolInstalled = false
let schemeRegistered = false
const sdkSenders = new Map<number, (request: SubappSdkRequest) => Promise<unknown>>()
const serviceSenders = new Map<string, WebContents>()
const pendingToolCalls = new Map<string, { installationId: string; resolve: (response: SubappToolRpcResponse) => void }>()
const activeJobByInstallation = new Map<string, string>()
const pendingJobs = new Map<string, { installationId: string; resolve: () => void; reject: (error: Error) => void; reportProgress: (progress: { current: number; total?: number; message?: string }) => Promise<void> }>()
const toolTimeoutMs = 60_000

/** Host Proxy 唯一可用的 Service RPC；Service Runtime 停止或未注册时失败关闭。 */
export const createElectronSubappJobExecutor = (): SubappJobExecutor => ({
  async execute(job, signal, reportProgress) {
    const service = serviceSenders.get(job.installationId)
    if (service === undefined || service.isDestroyed()) throw new Error("Subapp Service Runtime 未运行。")
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { pendingJobs.delete(job.jobId); reject(new Error("Subapp Job 已取消。")) }
      signal.addEventListener("abort", abort, { once: true })
      pendingJobs.set(job.jobId, { installationId: job.installationId, reportProgress, resolve: () => { activeJobByInstallation.delete(job.installationId); signal.removeEventListener("abort", abort); resolve() }, reject: error => { activeJobByInstallation.delete(job.installationId); signal.removeEventListener("abort", abort); reject(error) } })
      activeJobByInstallation.set(job.installationId, job.jobId)
      service.send("pi-subapp:job-request", { jobId: job.jobId, input: job.input })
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
  dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest; jobId?: string }): Promise<unknown>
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
    if (pending === undefined || serviceSenders.get(pending.installationId)?.id !== event.sender.id) throw new SubappPackageError("不受信任的 Subapp Job progress。")
    await pending.reportProgress(input.progress)
  })
  ipcMain.handle("pi-subapp:job-result", async (event, input: unknown) => {
    if (!isJobResult(input)) throw new SubappPackageError("无效 Subapp Job 响应。")
    const pending = pendingJobs.get(input.jobId)
    if (pending === undefined || serviceSenders.get(pending.installationId)?.id !== event.sender.id) throw new SubappPackageError("不受信任的 Subapp Job 响应。")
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
  ipcMain.handle("pi-subapp:sdk", async (event, request: unknown) => {
    const dispatch = sdkSenders.get(event.sender.id)
    if (dispatch === undefined || !isSdkRequest(request)) throw new SubappPackageError("不受信任或无效的 Subapp SDK 请求。")
    return await dispatch(request)
  })
  protocol.handle(scheme, async request => {
    const url = new URL(request.url)
    const root = packageRoots.get(url.hostname)
    if (root === undefined) return new Response("not found", { status: 404 })
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "")
    if (relative === "service/index.html") {
      return new Response("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; connect-src 'none'; object-src 'none'\"><script src=\"./index.js\"></script>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    }
    const target = path.resolve(root, relative)
    if (!target.startsWith(`${root}${path.sep}`)) return new Response("forbidden", { status: 403 })
    try {
      const bytes = await readFile(target)
      const type = target.endsWith(".html") ? "text/html; charset=utf-8" : target.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream"
      return new Response(bytes, { headers: { "content-type": type } })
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
  readonly #resolvePackage: (installation: SubappInstallation) => Promise<string>
  readonly #dispatcher: SubappSdkDispatcher
  readonly #onServiceCrash?: (installationId: string, message: string) => void
  readonly #onUiClose?: (installationId: string) => void

  constructor(input: { host: BrowserWindow; preload: string; resolvePackage: (installation: SubappInstallation) => Promise<string>; dispatcher: SubappSdkDispatcher; onServiceCrash?: (installationId: string, message: string) => void; onUiClose?: (installationId: string) => void }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#resolvePackage = input.resolvePackage
    this.#dispatcher = input.dispatcher
    this.#onServiceCrash = input.onServiceCrash
    this.#onUiClose = input.onUiClose
  }

  async create(installation: SubappInstallation): Promise<SubappRuntimeHandle> {
    const packageRoot = await this.#resolvePackage(installation)
    return new ElectronSubappRuntime({ host: this.#host, preload: this.#preload, installation, packageRoot, dispatcher: this.#dispatcher, onServiceCrash: this.#onServiceCrash, onUiClose: this.#onUiClose })
  }
}

const isJobProgress = (value: unknown): value is { jobId: string; progress: { current: number; total?: number; message?: string } } =>
  typeof value === "object" && value !== null && typeof (value as { jobId?: unknown }).jobId === "string" && typeof (value as { progress?: unknown }).progress === "object" && (value as { progress?: unknown }).progress !== null

const isJobResult = (value: unknown): value is { jobId: string; ok: boolean; message?: string } =>
  typeof value === "object" && value !== null && typeof (value as { jobId?: unknown }).jobId === "string" && typeof (value as { ok?: unknown }).ok === "boolean"

const isToolResult = (value: unknown): value is { requestId: string; response: SubappToolRpcResponse } =>
  typeof value === "object" && value !== null && typeof (value as { requestId?: unknown }).requestId === "string"
  && typeof (value as { response?: unknown }).response === "object" && (value as { response?: unknown }).response !== null

const isSdkRequest = (value: unknown): value is SubappSdkRequest =>
  typeof value === "object" && value !== null
  && typeof (value as { operation?: unknown }).operation === "string"
  && typeof (value as { payload?: unknown }).payload === "object"
  && (value as { payload?: unknown }).payload !== null

class ElectronSubappRuntime implements SubappRuntimeHandle {
  readonly #host: BrowserWindow
  readonly #preload: string
  readonly #installation: SubappInstallation
  readonly #packageRoot: string
  readonly #dispatcher: SubappSdkDispatcher
  readonly #onServiceCrash?: (installationId: string, message: string) => void
  readonly #onUiClose?: (installationId: string) => void
  #ui: WebContentsView | undefined
  #service: WebContentsView | undefined
  #stopping = false
  #stopThemeListener: (() => void) | undefined

  constructor(input: { host: BrowserWindow; preload: string; installation: SubappInstallation; packageRoot: string; dispatcher: SubappSdkDispatcher; onServiceCrash?: (installationId: string, message: string) => void; onUiClose?: (installationId: string) => void }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#installation = input.installation
    this.#packageRoot = input.packageRoot
    this.#dispatcher = input.dispatcher
    this.#onServiceCrash = input.onServiceCrash
    this.#onUiClose = input.onUiClose
  }

  async start(): Promise<void> {
    if (this.#host.isDestroyed()) throw new SubappPackageError("宿主窗口已关闭，拒绝启动 Subapp Runtime。")
    packageRoots.set(this.#installation.installationId, this.#packageRoot)
    const options = { preload: this.#preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false }
    this.#ui = new WebContentsView({ webPreferences: options })
    this.#service = new WebContentsView({ webPreferences: options })
    this.#host.contentView.addChildView(this.#ui)
    this.#host.contentView.addChildView(this.#service)
    this.#ui.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    this.#service.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    for (const [source, view] of [["ui", this.#ui], ["service", this.#service]] as const) {
      sdkSenders.set(view.webContents.id, async request => await this.#dispatcher.dispatch({ installation: this.#installation, source, request, jobId: source === "service" ? activeJobByInstallation.get(this.#installation.installationId) : undefined }))
      if (source === "service") serviceSenders.set(this.#installation.installationId, view.webContents)
      // 禁止 popup、外链导航和嵌套 webview；package 只能留在受控 pi-subapp origin。
      view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
      view.webContents.on("will-navigate", event => event.preventDefault())
      view.webContents.on("will-frame-navigate", event => event.preventDefault())
      view.webContents.on("will-attach-webview", event => event.preventDefault())
      if (source === "ui") view.webContents.on("before-input-event", (event, input) => {
        if (input.type !== "keyDown") return
        if (input.key === "Escape") { event.preventDefault(); this.#onUiClose?.(this.#installation.installationId); return }
        if ((input.control || input.meta) && ["c", "v", "x"].includes(input.key.toLowerCase())) event.preventDefault()
      })
      if (source === "service") view.webContents.once("render-process-gone", (_event, details) => { if (!this.#stopping) this.#onServiceCrash?.(this.#installation.installationId, `Service Runtime 崩溃：${details.reason}`) })
    }
    const publishTheme = (): void => this.#ui?.webContents.send("pi-subapp:theme", nativeTheme.shouldUseDarkColors ? "dark" : "light")
    nativeTheme.on("updated", publishTheme)
    this.#stopThemeListener = () => nativeTheme.removeListener("updated", publishTheme)
    await Promise.all([
      this.#ui.webContents.loadURL(`${scheme}://${this.#installation.installationId}/ui/index.html`),
      this.#service.webContents.loadURL(`${scheme}://${this.#installation.installationId}/service/index.html`),
    ])
    publishTheme()
  }

  setUiVisible(visible: boolean, bounds?: { x: number; y: number; width: number; height: number }): void {
    if (this.#ui === undefined || this.#ui.webContents.isDestroyed()) throw new SubappPackageError("Subapp UI Runtime 未运行。")
    this.#ui.setBounds(visible && bounds !== undefined ? bounds : { x: 0, y: 0, width: 1, height: 1 })
    this.#ui.webContents.setAudioMuted(!visible)
    this.#ui.webContents.send("pi-subapp:lifecycle", { type: visible ? "shown" : "hidden" })
  }

  async stop(): Promise<void> {
    this.#stopping = true
    this.#stopThemeListener?.()
    this.#stopThemeListener = undefined
    for (const view of [this.#ui, this.#service]) {
      if (view !== undefined) sdkSenders.delete(view.webContents.id)
      if (view !== undefined && serviceSenders.get(this.#installation.installationId)?.id === view.webContents.id) {
        serviceSenders.delete(this.#installation.installationId)
        for (const [jobId, pending] of pendingJobs) if (pending.installationId === this.#installation.installationId) { pendingJobs.delete(jobId); pending.reject(new Error("Subapp Service Runtime 已停止。")) }
      }
      if (view !== undefined && !view.webContents.isDestroyed()) view.webContents.close()
    }
    this.#ui = undefined
    this.#service = undefined
    packageRoots.delete(this.#installation.installationId)
  }
}
