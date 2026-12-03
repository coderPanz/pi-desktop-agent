import { ipcMain, session, WebContentsView, type BrowserWindow, type IpcMainInvokeEvent } from "electron"
import type { BrowserState } from "@pi/shared-types"

const channels = ["open", "navigate", "back", "forward", "reload", "set-bounds", "close"] as const

/** 网页不加载 preload，也不与主窗口或子应用共享登录会话。 */
export function registerBrowser(input: { host: BrowserWindow; isTrustedSender: (event: IpcMainInvokeEvent) => boolean }): () => void {
  const browserSession = session.fromPartition("persist:browser")
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  browserSession.setPermissionCheckHandler(() => false)
  const preventDownload = (event: Electron.Event): void => event.preventDefault()
  browserSession.on("will-download", preventDownload)
  let view: WebContentsView | undefined
  let requestedUrl = ""
  let error: string | undefined

  const state = (): BrowserState => {
    const contents = view?.webContents
    return {
      url: requestedUrl || contents?.getURL() || "",
      title: contents?.getTitle() ?? "",
      loading: contents?.isLoading() ?? false,
      canGoBack: contents?.navigationHistory.canGoBack() ?? false,
      canGoForward: contents?.navigationHistory.canGoForward() ?? false,
      ...(error === undefined ? {} : { error }),
    }
  }
  const publish = (): void => { if (!input.host.isDestroyed()) input.host.webContents.send("pi:browser:state", state()) }
  const navigate = (value: string): void => {
    const url = browserUrl(value)
    if (view === undefined || view.webContents.isDestroyed()) throw new Error("浏览器未打开。")
    requestedUrl = url
    error = undefined
    publish()
    void view.webContents.loadURL(url).catch(() => {})
  }
  const createView = (): WebContentsView => {
    if (view !== undefined && !view.webContents.isDestroyed()) return view
    const created = new WebContentsView({ webPreferences: { partition: "persist:browser", sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } })
    view = created
    created.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    input.host.contentView.addChildView(created)
    const contents = created.webContents
    const publishCurrent = (): void => { if (view === created) publish() }
    contents.setWindowOpenHandler(({ url }) => {
      if (isBrowserUrl(url)) navigate(url)
      return { action: "deny" }
    })
    contents.on("will-navigate", event => { if (!isBrowserUrl(event.url)) event.preventDefault() })
    contents.on("will-redirect", event => { if (event.isMainFrame && !isBrowserUrl(event.url)) event.preventDefault() })
    contents.on("did-start-navigation", event => {
      if (view === created && event.isMainFrame && !event.isSameDocument) { requestedUrl = event.url; error = undefined; publish() }
    })
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (view === created && isMainFrame && code !== -3) { requestedUrl = url; error = `网页加载失败：${description}`; publish() }
    })
    contents.on("did-start-loading", publishCurrent)
    contents.on("did-stop-loading", publishCurrent)
    contents.on("did-navigate", (_event, url) => { if (view === created) { requestedUrl = url; publish() } })
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => { if (view === created && isMainFrame) { requestedUrl = url; publish() } })
    contents.on("page-title-updated", publishCurrent)
    contents.on("render-process-gone", () => { if (view === created) { error = "网页进程已退出，请刷新重试。"; publish() } })
    return created
  }
  const close = (): void => {
    if (view !== undefined) {
      const closing = view
      view = undefined
      if (!input.host.isDestroyed()) input.host.contentView.removeChildView(closing)
      if (!closing.webContents.isDestroyed()) closing.webContents.close()
    }
    requestedUrl = ""
    error = undefined
  }

  const register = (name: typeof channels[number], handler: (arg: unknown) => unknown): void => {
    ipcMain.handle(`pi:browser:${name}`, (event, arg: unknown) => {
      if (!input.isTrustedSender(event)) throw new Error("不受信任的浏览器请求。")
      return handler(arg)
    })
  }
  register("open", (url?: unknown) => {
    if (url !== undefined && typeof url !== "string") throw new Error("网址无效。")
    if (url !== undefined) browserUrl(url)
    createView()
    if (url !== undefined) navigate(url)
    return state()
  })
  register("navigate", (url: unknown) => { if (typeof url !== "string") throw new Error("网址无效。"); navigate(url) })
  register("back", () => { if (view?.webContents.navigationHistory.canGoBack()) view.webContents.navigationHistory.goBack() })
  register("forward", () => { if (view?.webContents.navigationHistory.canGoForward()) view.webContents.navigationHistory.goForward() })
  register("reload", () => {
    if (error !== undefined && requestedUrl !== "") { navigate(requestedUrl); return }
    error = undefined
    view?.webContents.reload()
  })
  register("set-bounds", (bounds: unknown) => {
    if (view === undefined) return
    if (bounds === null) { view.setBounds({ x: 0, y: 0, width: 0, height: 0 }); return }
    if (typeof bounds !== "object" || bounds === null) throw new Error("浏览器位置无效。")
    const value = bounds as Record<string, unknown>
    if (![value.x, value.y, value.width, value.height].every(item => typeof item === "number" && Number.isFinite(item))) throw new Error("浏览器位置无效。")
    const hostBounds = input.host.getContentBounds()
    const x = Math.min(hostBounds.width, Math.max(0, Math.round(value.x as number)))
    const y = Math.min(hostBounds.height, Math.max(0, Math.round(value.y as number)))
    view.setBounds({ x, y, width: Math.max(0, Math.min(hostBounds.width - x, Math.round(value.width as number))), height: Math.max(0, Math.min(hostBounds.height - y, Math.round(value.height as number))) })
  })
  register("close", close)
  return () => { for (const name of channels) ipcMain.removeHandler(`pi:browser:${name}`); close(); browserSession.removeListener("will-download", preventDownload) }
}

function isBrowserUrl(value: string): boolean {
  try { return ["https:", "http:"].includes(new URL(value).protocol) } catch { return false }
}

function browserUrl(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 8192) throw new Error("请输入有效网址。")
  const normalized = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  if (!isBrowserUrl(normalized)) throw new Error("只支持 HTTP 或 HTTPS 网址。")
  return new URL(normalized).href
}
