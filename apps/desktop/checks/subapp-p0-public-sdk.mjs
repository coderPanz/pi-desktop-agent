/* global Response, URL, clearInterval, clearTimeout, console, setInterval, setTimeout */

/**
 * P0.2：验证 preload 只提供版本化窄 SDK，Main Process 根据 WebContents 身份而非页面参数识别安装实例。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, ipcMain, protocol, WebContentsView } from "electron"

const scheme = "pi-subapp-sdk-p0"
const installations = ["p0-installation-a", "p0-installation-b"]
protocol.registerSchemesAsPrivileged([{
  scheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}])

const run = async () => {
  let root
  let host
  const views = []
  const senderInstallations = new Map()
  const reports = new Map()
  const deadline = setTimeout(() => {
    console.error("P0.2 Public SDK 超过 15 秒仍未结束，强制退出。")
    app.exit(1)
  }, 15_000)

  try {
    root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-sdk-p0-"))
    const preload = path.join(root, "preload.cjs")
    await writeFile(preload, `
      const { contextBridge, ipcRenderer } = require("electron")
      contextBridge.exposeInMainWorld("piSubapp", Object.freeze({
        apiVersion: "1",
        invoke: request => ipcRenderer.invoke("subapp-p0:invoke", request),
      }))
    `, "utf8")
    await writeFile(path.join(root, "index.html"), `<!doctype html>
      <meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'">
      <script src="./probe.js"></script>
    `, "utf8")
    await writeFile(path.join(root, "probe.js"), `
      window.addEventListener("DOMContentLoaded", async () => {
        const own = location.hostname
        const other = own === "${installations[0]}" ? "${installations[1]}" : "${installations[0]}"
        const invoke = async installationId =>
          await window.piSubapp.invoke({ installationId, method: "runtime.identity" })
        const report = {
          own,
          process: typeof globalThis.process,
          rawIpc: typeof globalThis.ipcRenderer,
          sdk: typeof globalThis.piSubapp,
          apiVersion: window.piSubapp.apiVersion,
          valid: await invoke(own),
          forged: await invoke(other),
        }
        await window.piSubapp.invoke({ installationId: own, method: "probe.report", payload: report })
      })
    `, "utf8")

    await app.whenReady()
    protocol.handle(scheme, async request => {
      const url = new URL(request.url)
      if (!installations.includes(url.hostname)) return new Response("not found", { status: 404 })
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "")
      const target = path.resolve(root, relative)
      if (!target.startsWith(`${root}${path.sep}`)) return new Response("forbidden", { status: 403 })
      try {
        return new Response(await readFile(target), {
          headers: {
            "content-type": target.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
          },
        })
      } catch {
        return new Response("not found", { status: 404 })
      }
    })

    host = new BrowserWindow({ show: false })
    ipcMain.handle("subapp-p0:invoke", (event, request) => {
      const trustedInstallation = senderInstallations.get(event.sender.id)
      if (trustedInstallation === undefined)
        return { ok: false, error: { code: "unknown_sender", message: "未知 Subapp sender。" } }
      if (request?.installationId !== trustedInstallation)
        return { ok: false, error: { code: "sender_installation_mismatch", message: "installationId 与可信 sender 不匹配。" } }
      if (request.method === "runtime.identity")
        return { ok: true, value: { installationId: trustedInstallation } }
      if (request.method === "probe.report") {
        reports.set(trustedInstallation, request.payload)
        return { ok: true, value: { accepted: true } }
      }
      return { ok: false, error: { code: "unknown_method", message: "未声明的 Public SDK 方法。" } }
    })

    for (const [index, installationId] of installations.entries()) {
      const view = new WebContentsView({
        webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
      })
      views.push(view)
      senderInstallations.set(view.webContents.id, installationId)
      host.contentView.addChildView(view)
      view.setBounds({ x: index * 400, y: 0, width: 400, height: 300 })
      view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
      await view.webContents.loadURL(`${scheme}://${installationId}/index.html`)
    }

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("等待两个 Subapp 通过 SDK 回报超时。")), 8_000)
      const timer = setInterval(() => {
        if (reports.size !== installations.length) return
        clearInterval(timer)
        clearTimeout(timeout)
        resolve()
      }, 25)
    })

    for (const installationId of installations) {
      const report = reports.get(installationId)
      assert.deepEqual(report, {
        own: installationId,
        process: "undefined",
        rawIpc: "undefined",
        sdk: "object",
        apiVersion: "1",
        valid: { ok: true, value: { installationId } },
        forged: {
          ok: false,
          error: { code: "sender_installation_mismatch", message: "installationId 与可信 sender 不匹配。" },
        },
      })
    }
    console.log("✓ P0.2 Public SDK｜窄 SDK、sender 绑定与跨安装伪造拒绝通过")
  } catch (error) {
    console.error("P0.2 Public SDK 失败", error)
    clearTimeout(deadline)
    app.exit(1)
    return
  }

  clearTimeout(deadline)
  ipcMain.removeHandler("subapp-p0:invoke")
  if (host !== undefined && !host.isDestroyed()) host.destroy()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  app.exit(0)
}

void run()
