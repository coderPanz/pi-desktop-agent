/* global Response, URL, clearTimeout, console, setTimeout */

/** P0.6：受控构建 browser bundle，并在真正 sandboxed WebContentsView 中运行 Service Runtime。 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { build } from "esbuild"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, ipcMain, protocol, WebContentsView } from "electron"

const scheme = "pi-subapp-service-p0"
const installationId = "p0-service-installation"
const channel = "subapp-p0-service"
protocol.registerSchemesAsPrivileged([{
  scheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}])

class ServiceRuntime {
  #host
  #view
  #ready
  #stopped = false
  #pending = new Map()

  constructor(packageRoot, preload) {
    this.packageRoot = packageRoot
    this.preload = preload
  }

  async start() {
    this.#host = new BrowserWindow({ show: false })
    this.#view = new WebContentsView({
      webPreferences: {
        preload: this.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    })
    this.#host.contentView.addChildView(this.#view)
    this.#view.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    this.#view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    this.#view.webContents.on("render-process-gone", () => this.#failAll(new Error("runtime_unavailable")))
    this.#view.webContents.on("destroyed", () => this.#failAll(new Error("runtime_unavailable")))

    const ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("service_ready_timeout")), 8_000)
      ipcMain.handle(`${channel}:ready`, (event, observation) => {
        if (event.sender.id !== this.#view.webContents.id) throw new Error("untrusted_service_sender")
        clearTimeout(timeout)
        resolve(observation)
        return { accepted: true }
      })
      ipcMain.handle(`${channel}:response`, (event, response) => {
        if (event.sender.id !== this.#view.webContents.id) throw new Error("untrusted_service_sender")
        const pending = this.#pending.get(response.requestId)
        if (pending === undefined) return { accepted: false }
        clearTimeout(pending.timeout)
        if (pending.cancelDeadline !== undefined) clearTimeout(pending.cancelDeadline)
        this.#pending.delete(response.requestId)
        if (pending.timedOut) pending.reject(new Error("service_timeout"))
        else pending.resolve(response.result)
        return { accepted: true }
      })
    })
    await this.#view.webContents.loadURL(`${scheme}://${installationId}/service.html`)
    this.#ready = await ready
    return this.#ready
  }

  invoke(kind, payload, timeoutMs = 1_000) {
    if (this.#stopped || this.#view === undefined || this.#view.webContents.isDestroyed())
      return Promise.reject(new Error("runtime_unavailable"))
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = this.#pending.get(requestId)
        if (pending === undefined) return
        pending.timedOut = true
        this.#view.webContents.send(`${channel}:cancel`, { requestId })
        // Service 崩溃或忽略 cancel 时仍必须在很短时间内失败关闭。
        pending.cancelDeadline = setTimeout(() => {
          this.#pending.delete(requestId)
          reject(new Error("service_timeout"))
        }, 100)
      }, timeoutMs)
      this.#pending.set(requestId, { resolve, reject, timeout, timedOut: false, cancelDeadline: undefined })
      this.#view.webContents.send(`${channel}:request`, { requestId, kind, payload })
    })
  }

  cancel(requestId) {
    const pending = this.#pending.get(requestId)
    if (pending === undefined) return false
    this.#view.webContents.send(`${channel}:cancel`, { requestId })
    return true
  }

  stop() {
    this.#stopped = true
    this.#failAll(new Error("runtime_unavailable"))
    if (this.#host !== undefined && !this.#host.isDestroyed()) this.#host.destroy()
  }

  dispose() {
    ipcMain.removeHandler(`${channel}:ready`)
    ipcMain.removeHandler(`${channel}:response`)
    this.stop()
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout)
      if (pending.cancelDeadline !== undefined) clearTimeout(pending.cancelDeadline)
      pending.reject(error)
    }
    this.#pending.clear()
  }
}

const run = async () => {
  let root
  let runtime
  const deadline = setTimeout(() => {
    console.error("P0.6 Service Runtime 超过 20 秒仍未结束，强制退出。")
    app.exit(1)
  }, 20_000)
  try {
    root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-p0-service-"))
    const source = path.join(root, "source")
    const packageRoot = path.join(root, "package")
    const preload = path.join(root, "service-preload.cjs")
    await mkdir(source, { recursive: true })
    await writeFile(path.join(root, "service.html"), `<!doctype html>
      <meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'">
      <script src="./service.js"></script>
    `, "utf8")
    await writeFile(preload, `
      const { contextBridge, ipcRenderer } = require("electron")
      const subscribe = (channel, listener) => {
        const wrapped = (_event, payload) => listener(payload)
        ipcRenderer.on(channel, wrapped)
        return () => ipcRenderer.removeListener(channel, wrapped)
      }
      contextBridge.exposeInMainWorld("piSubappService", Object.freeze({
        ready: observation => ipcRenderer.invoke("${channel}:ready", observation),
        respond: response => ipcRenderer.invoke("${channel}:response", response),
        onRequest: listener => subscribe("${channel}:request", listener),
        onCancel: listener => subscribe("${channel}:cancel", listener),
      }))
    `, "utf8")
    await writeFile(path.join(source, "service.ts"), `
      const timers = new Map()
      const reply = (requestId, result) => window.piSubappService.respond({ requestId, result }).catch(() => undefined)
      window.piSubappService.onRequest(({ requestId, kind, payload }) => {
        if (kind === "echo") return void reply(requestId, { ok: true, value: payload })
        if (kind === "delay") {
          timers.set(requestId, setTimeout(() => {
            timers.delete(requestId)
            void reply(requestId, { ok: true, value: "finished" })
          }, payload.ms))
        }
      })
      window.piSubappService.onCancel(({ requestId }) => {
        const timer = timers.get(requestId)
        if (timer !== undefined) clearTimeout(timer)
        timers.delete(requestId)
        void reply(requestId, { ok: false, code: "cancelled" })
      })
      void window.piSubappService.ready({
        process: typeof globalThis.process,
        require: typeof globalThis.require,
        ipcRenderer: typeof globalThis.ipcRenderer,
        bridge: typeof window.piSubappService,
      })
    `, "utf8")
    await build({
      entryPoints: [path.join(source, "service.ts")],
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "es2022",
      outfile: path.join(packageRoot, "service.js"),
    })
    await writeFile(path.join(packageRoot, "service.html"), await readFile(path.join(root, "service.html")))

    await app.whenReady()
    protocol.handle(scheme, async request => {
      const url = new URL(request.url)
      if (url.hostname !== installationId) return new Response("not found", { status: 404 })
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "")
      const target = path.resolve(packageRoot, relative)
      if (!target.startsWith(`${packageRoot}${path.sep}`)) return new Response("forbidden", { status: 403 })
      try {
        return new Response(await readFile(target), {
          headers: { "content-type": target.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8" },
        })
      } catch {
        return new Response("not found", { status: 404 })
      }
    })

    runtime = new ServiceRuntime(packageRoot, preload)
    assert.deepEqual(await runtime.start(), {
      process: "undefined",
      require: "undefined",
      ipcRenderer: "undefined",
      bridge: "object",
    })
    assert.deepEqual(await runtime.invoke("echo", { value: "service-ok" }), { ok: true, value: { value: "service-ok" } })

    // timeout 会向 Service Runtime 发出 cancel；Host 必须立即将调用结算为失败，不能无限等待。
    await assert.rejects(async () => await runtime.invoke("delay", { ms: 500 }, 20), /service_timeout/)
    runtime.stop()
    await assert.rejects(async () => await runtime.invoke("echo", {}), /runtime_unavailable/)
    console.log("✓ P0.6 Service Runtime｜受控 browser bundle、sandbox、RPC、超时与失败关闭通过")
  } catch (error) {
    console.error("P0.6 Service Runtime 失败", error)
    clearTimeout(deadline)
    app.exit(1)
    return
  }
  clearTimeout(deadline)
  runtime?.dispose()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  app.exit(0)
}

void run()
