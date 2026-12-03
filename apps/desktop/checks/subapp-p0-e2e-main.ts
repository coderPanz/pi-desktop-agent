import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { app, BrowserWindow, ipcMain, protocol, WebContentsView } from "electron"
import { createPiRegistry } from "@pi/core"
import { Type } from "typebox"

import { CapabilityBroker, CapabilityDeniedError, type CapabilitySet } from "../src/main/subapps/capability-broker.ts"
import { createSubappExtensionProxy, type SubappToolRpc } from "../src/main/subapps/extension-proxy.ts"
import { StorageBroker } from "../src/main/subapps/storage-broker.ts"

const scheme = "pi-subapp-p0-e2e"
const channel = "subapp-p0-e2e"
const installationId = "p0-e2e-installation"
const workspaceId = "p0-e2e-workspace"
protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])

const allowed: CapabilitySet = {
  contexts: ["service"],
  files: { workspaceRead: true, workspaceWrite: false },
}

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-p0-e2e-"))
  const workspace = path.join(root, "workspace")
  const packageRoot = path.join(root, "package")
  const preload = path.join(root, "preload.cjs")
  let host: BrowserWindow | undefined
  let view: WebContentsView | undefined
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout> }>()
  try {
    await mkdir(workspace, { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(path.join(workspace, "summary.txt"), "workspace summary")
    await writeFile(preload, `
      const { contextBridge, ipcRenderer } = require("electron")
      const subscribe = (name, listener) => { const wrapped = (_event, value) => listener(value); ipcRenderer.on(name, wrapped); return () => ipcRenderer.removeListener(name, wrapped) }
      contextBridge.exposeInMainWorld("piSubappService", Object.freeze({
        ready: value => ipcRenderer.invoke("${channel}:ready", value),
        response: value => ipcRenderer.invoke("${channel}:response", value),
        onTool: listener => subscribe("${channel}:tool", listener),
        readWorkspace: relativePath => ipcRenderer.invoke("${channel}:capability", { operation: "workspace.read", relativePath }),
        storageSet: (key, value) => ipcRenderer.invoke("${channel}:capability", { operation: "storage.set", key, value }),
      }))
    `)
    await writeFile(path.join(packageRoot, "service.html"), `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'none'"><script src="./service.js"></script>`)
    await writeFile(path.join(packageRoot, "service.js"), `
      window.piSubappService.onTool(async request => {
        const read = await window.piSubappService.readWorkspace("summary.txt")
        if (!read.ok) return void window.piSubappService.response({ requestId: request.requestId, result: { ok: false, code: read.code, message: read.message } })
        const stored = await window.piSubappService.storageSet("last-summary", read.value)
        if (!stored.ok) return void window.piSubappService.response({ requestId: request.requestId, result: { ok: false, code: stored.code, message: stored.message } })
        void window.piSubappService.response({ requestId: request.requestId, result: { ok: true, output: read.value, structuredOutput: { summary: read.value, persisted: true } } })
      })
      void window.piSubappService.ready({ process: typeof globalThis.process, require: typeof globalThis.require, ipcRenderer: typeof globalThis.ipcRenderer, bridge: typeof window.piSubappService })
    `)

    const broker = new CapabilityBroker({ installationId, workspaceId, workspaceRoot: workspace, requested: allowed, grant: allowed, policy: allowed })
    const storage = await StorageBroker.open({ dataRoot: root, installationId })
    await app.whenReady()
    protocol.handle(scheme, async request => {
      const url = new URL(request.url)
      if (url.hostname !== installationId) return new Response("not found", { status: 404 })
      const target = path.resolve(packageRoot, decodeURIComponent(url.pathname).replace(/^\/+/, ""))
      if (!target.startsWith(`${packageRoot}${path.sep}`)) return new Response("forbidden", { status: 403 })
      try { return new Response(await readFile(target), { headers: { "content-type": target.endsWith(".html") ? "text/html" : "text/javascript" } }) }
      catch { return new Response("not found", { status: 404 }) }
    })

    host = new BrowserWindow({ show: false })
    view = new WebContentsView({ webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false } })
    host.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 })
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    const ready = new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("service_ready_timeout")), 8_000)
      ipcMain.handle(`${channel}:ready`, (event, value) => {
        if (event.sender.id !== view?.webContents.id) throw new Error("untrusted_sender")
        clearTimeout(timeout); resolve(value); return { ok: true }
      })
    })
    ipcMain.handle(`${channel}:response`, (event, payload) => {
      if (event.sender.id !== view?.webContents.id) throw new Error("untrusted_sender")
      const call = pending.get(payload.requestId)
      if (call === undefined) return { ok: false }
      clearTimeout(call.timeout); pending.delete(payload.requestId); call.resolve(payload.result); return { ok: true }
    })
    ipcMain.handle(`${channel}:capability`, async (event, request) => {
      if (event.sender.id !== view?.webContents.id) return { ok: false, code: "untrusted_sender", message: "sender 不可信" }
      const context = { installationId, workspaceId, source: "service" as const }
      try {
        if (request.operation === "workspace.read") return { ok: true, value: await broker.readWorkspace(context, request.relativePath) }
        if (request.operation === "storage.set") { storage.setKv(context, "workspace", request.key, request.value); return { ok: true } }
        return { ok: false, code: "unknown_operation", message: "不支持的 SDK 方法" }
      } catch (error) {
        return { ok: false, code: error instanceof CapabilityDeniedError ? "capability_denied" : "failed", message: String(error instanceof Error ? error.message : error) }
      }
    })
    await view.webContents.loadURL(`${scheme}://${installationId}/service.html`)
    assert.deepEqual(await ready, { process: "undefined", require: "undefined", ipcRenderer: "undefined", bridge: "object" })

    const rpc: SubappToolRpc = { invoke: async request => await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { pending.delete(request.requestId); reject(new Error("service_timeout")) }, 2_000)
      pending.set(request.requestId, { resolve, reject, timeout })
      view?.webContents.send(`${channel}:tool`, request)
    }).then(result => result as never) }
    const registry = createPiRegistry()
    registry.install(createSubappExtensionProxy({ packageId: "e2e-helper", installationId, tools: [{ name: "workspace_summary", description: "读取工作区摘要。", parameters: Type.Object({}) }] }, rpc))
    const tool = registry.snapshot().tools().find(entry => entry.tool.name === "user.e2e-helper.workspace_summary")?.tool
    if (tool === undefined) throw new Error("proxy tool 未注册")
    const success = await tool.execute({}, {} as never, BACKGROUND_CONTEXT)
    assert.deepEqual(success.structuredOutput, { ok: true, result: { summary: "workspace summary", persisted: true } })
    assert.equal(storage.getKv({ installationId, workspaceId }, "workspace", "last-summary"), "workspace summary")

    broker.setGrant({ contexts: ["service"], files: { workspaceRead: false } })
    const denied = await tool.execute({}, {} as never, BACKGROUND_CONTEXT)
    assert.equal(denied.isError, true)
    assert.deepEqual(denied.structuredOutput, { ok: false, code: "capability_denied", message: "工作区文件能力未被 manifest、用户授权和宿主策略共同允许。" })
    assert.equal(storage.getKv({ installationId, workspaceId }, "workspace", "last-summary"), "workspace summary")
    assert.equal(broker.auditEvents.at(-1)?.outcome, "denied")
    console.log("✓ P0.8 E2E｜Host Tool → Service → Broker / Storage → structured result；撤销后失败关闭通过")
    await storage.close()
  } finally {
    for (const call of pending.values()) { clearTimeout(call.timeout); call.reject(new Error("runtime_unavailable")) }
    ipcMain.removeHandler(`${channel}:ready`); ipcMain.removeHandler(`${channel}:response`); ipcMain.removeHandler(`${channel}:capability`)
    if (host !== undefined && !host.isDestroyed()) host.destroy()
    await rm(root, { recursive: true, force: true })
  }
  app.exit(0)
}

void run().catch(error => { console.error("P0.8 E2E 失败", error); app.exit(1) })
