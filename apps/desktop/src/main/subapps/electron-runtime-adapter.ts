import path from "node:path"
import { readFile } from "node:fs/promises"

import { ipcMain, protocol, WebContentsView } from "electron"
import type { BrowserWindow } from "electron"
import type { SubappInstallation, SubappSdkRequest } from "@pi/shared-types"

import type { SubappRuntimeFactory, SubappRuntimeHandle } from "./runtime-manager.ts"
import { SubappPackageError } from "./package-store.ts"

const scheme = "pi-subapp"
const packageRoots = new Map<string, string>()
let protocolInstalled = false
let schemeRegistered = false
const sdkSenders = new Map<number, (request: SubappSdkRequest) => Promise<unknown>>()

export interface SubappSdkDispatcher {
  dispatch(input: { installation: SubappInstallation; source: "ui" | "service"; request: SubappSdkRequest }): Promise<unknown>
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

  constructor(input: { host: BrowserWindow; preload: string; resolvePackage: (installation: SubappInstallation) => Promise<string>; dispatcher: SubappSdkDispatcher }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#resolvePackage = input.resolvePackage
    this.#dispatcher = input.dispatcher
  }

  async create(installation: SubappInstallation): Promise<SubappRuntimeHandle> {
    const packageRoot = await this.#resolvePackage(installation)
    return new ElectronSubappRuntime({ host: this.#host, preload: this.#preload, installation, packageRoot, dispatcher: this.#dispatcher })
  }
}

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
  #ui: WebContentsView | undefined
  #service: WebContentsView | undefined

  constructor(input: { host: BrowserWindow; preload: string; installation: SubappInstallation; packageRoot: string; dispatcher: SubappSdkDispatcher }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#installation = input.installation
    this.#packageRoot = input.packageRoot
    this.#dispatcher = input.dispatcher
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
      sdkSenders.set(view.webContents.id, async request => await this.#dispatcher.dispatch({ installation: this.#installation, source, request }))
      view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
      view.webContents.on("will-navigate", event => event.preventDefault())
    }
    await Promise.all([
      this.#ui.webContents.loadURL(`${scheme}://${this.#installation.installationId}/ui/index.html`),
      this.#service.webContents.loadURL(`${scheme}://${this.#installation.installationId}/service/index.html`),
    ])
  }

  async stop(): Promise<void> {
    for (const view of [this.#ui, this.#service]) {
      if (view !== undefined) sdkSenders.delete(view.webContents.id)
      if (view !== undefined && !view.webContents.isDestroyed()) view.webContents.close()
    }
    this.#ui = undefined
    this.#service = undefined
    packageRoots.delete(this.#installation.installationId)
  }
}
