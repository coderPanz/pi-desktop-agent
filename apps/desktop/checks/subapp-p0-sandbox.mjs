/* global Response, URL, clearTimeout, console, setTimeout */

/**
 * P0.1：真实 Electron 隔离验证。
 *
 * 这是独立的 Electron Main Process 入口，不是产品 Runtime。
 * 注意：入口模块不能在顶层 await app.whenReady()；Electron 会等待主入口执行完成后
 * 才进入 ready 生命周期，顶层 await 会形成死锁。下面用 void run() 启动异步流程。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, ipcMain, protocol, WebContentsView } from "electron"

const scheme = "pi-subapp-p0"
const installationId = "p0-isolated-runtime"
protocol.registerSchemesAsPrivileged([{
  scheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}])

const exitFailure = (message, error) => {
  console.error(message, error ?? "")
  app.exit(1)
}

const run = async () => {
  let root
  let host
  let view
  const hardDeadline = setTimeout(() => {
    exitFailure("P0.1 Subapp sandbox 超过 15 秒仍未结束，强制退出。")
  }, 15_000)

  try {
    root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-p0-"))
    const preload = path.join(root, "preload.cjs")
    const page = path.join(root, "index.html")
    const probe = path.join(root, "probe.js")
    await writeFile(preload, `
      const { contextBridge, ipcRenderer } = require("electron")
      contextBridge.exposeInMainWorld("piSubappProbe", Object.freeze({
        ping: () => ipcRenderer.invoke("subapp-p0:ping"),
        report: value => ipcRenderer.invoke("subapp-p0:report", value),
      }))
    `, "utf8")
    await writeFile(page, `<!doctype html>
      <meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'">
      <title>subapp p0</title>
      <script src="./probe.js"></script>
    `, "utf8")
    await writeFile(probe, `
      window.addEventListener("DOMContentLoaded", async () => {
        const observation = {
          process: typeof globalThis.process,
          require: typeof globalThis.require,
          ipcRenderer: typeof globalThis.ipcRenderer,
          electron: typeof globalThis.electron,
          bridge: typeof globalThis.piSubappProbe,
          origin: location.origin,
          ping: await globalThis.piSubappProbe.ping(),
        }
        await globalThis.piSubappProbe.report(observation)
      })
    `, "utf8")

    await app.whenReady()
    protocol.handle(scheme, async request => {
      const url = new URL(request.url)
      if (url.hostname !== installationId) return new Response("not found", { status: 404 })
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "")
      const target = path.resolve(root, relative)
      if (!target.startsWith(`${root}${path.sep}`)) return new Response("forbidden", { status: 403 })
      try {
        return new Response(await readFile(target), {
          headers: {
            "content-type": target.endsWith(".html")
              ? "text/html; charset=utf-8"
              : target.endsWith(".js")
                ? "text/javascript; charset=utf-8"
                : "application/octet-stream",
          },
        })
      } catch {
        return new Response("not found", { status: 404 })
      }
    })

    host = new BrowserWindow({ show: false })
    view = new WebContentsView({
      webPreferences: {
        preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    })
    host.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, width: 800, height: 600 })
    const entryUrl = `${scheme}://${installationId}/index.html`
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))

    const observation = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("等待 sandbox 页面回报超时。")), 8_000)
      ipcMain.handle("subapp-p0:ping", event => {
        if (event.sender.id !== view.webContents.id) throw new Error("非 Subapp WebContents 请求 bridge。")
        return "pong"
      })
      ipcMain.handle("subapp-p0:report", (event, value) => {
        if (event.sender.id !== view.webContents.id) throw new Error("非 Subapp WebContents 提交观察结果。")
        clearTimeout(timeout)
        resolve(value)
        return undefined
      })
      view.webContents.loadURL(entryUrl).catch(reject)
    })

    assert.deepEqual(observation, {
      process: "undefined",
      require: "undefined",
      ipcRenderer: "undefined",
      electron: "undefined",
      bridge: "object",
      origin: `${scheme}://${installationId}`,
      ping: "pong",
    })
    console.log("✓ P0.1 Subapp sandbox｜独立 WebContents、无 Node/raw IPC、窄 bridge 通过")
  } catch (error) {
    console.error("P0.1 Subapp sandbox 失败", error)
    clearTimeout(hardDeadline)
    app.exit(1)
    return
  }

  clearTimeout(hardDeadline)
  ipcMain.removeHandler("subapp-p0:ping")
  ipcMain.removeHandler("subapp-p0:report")
  if (host !== undefined && !host.isDestroyed()) host.destroy()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  app.exit(0)
}

void run()
