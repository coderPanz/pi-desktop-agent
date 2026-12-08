import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, session, WebContentsView } from "electron"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createPiRegistry } from "@pi/core"
import type { SubappPackageManifest } from "@pi/shared-types"

import { registerSubappScheme } from "../src/main/subapps/electron-runtime-adapter.ts"
import { SubappPlatform } from "../src/main/subapps/platform.ts"

registerSubappScheme()

const waitFor = async (predicate: () => Promise<boolean>, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error("等待 Subapp Runtime 状态超时。")
}

const manifest = (workspaceId: string): SubappPackageManifest => ({
  formatVersion: 1, apiVersion: 1, packageId: "runtime-e2e", packageVersion: "1.0.0",
  name: "Runtime E2E", description: "验证正式隔离 Runtime。",
  ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, extension: { formatVersion: 1, tools: [{ name: "ping", description: "返回 Service Runtime 状态。", parameters: { type: "object" }, requiredCapabilities: [] }] }, capabilities: [{ name: "storage.kv", required: true, reason: "保存子应用配置。" }, { name: "storage.records", required: true, reason: "保存子应用记录。" }, { name: "storage.blobs", required: true, reason: "保存子应用二进制数据。" }, { name: "workspace.read", required: true, reason: "读取工作区说明。", scopes: [`workspace:${workspaceId}`, "docs"] }, { name: "network.fetch", required: true, reason: "读取受信任服务。", scopes: ["host:127.0.0.1", "method:GET"] }],
})

const run = async (): Promise<void> => {
  const deadline = setTimeout(() => { console.error("M1 Runtime E2E 超时"); app.exit(1) }, 20_000)
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-runtime-e2e-"))
  let host: BrowserWindow | undefined
  let platform: SubappPlatform | undefined
  let networkRequests = 0
  const server = createServer((_request, response) => { networkRequests += 1; response.end("network-ok") })
  let exitCode = 0
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    const source = path.join(root, "bundle")
    const workspace = path.join(root, "workspace")
    const workspaceId = createHash("sha256").update(workspace).digest("hex").slice(0, 24)
    await mkdir(path.join(workspace, "docs"), { recursive: true })
    await writeFile(path.join(workspace, "docs/note.txt"), "workspace-ok")
    await mkdir(path.join(source, "ui"), { recursive: true })
    await mkdir(path.join(source, "service"), { recursive: true })
    const ui = "<!doctype html><script>window.__lifecycle=[]; window.__theme=undefined; window.piSubapp.system.onLifecycle(event => window.__lifecycle.push(event.type)); window.piSubapp.system.onTheme(theme => window.__theme=theme); void (async () => { await window.piSubapp.storage.set('e2e', { ok: true }); await window.piSubapp.storage.records.put('runs', 'one', { ok: true }); const blob = await window.piSubapp.storage.blobs.put(new TextEncoder().encode('ok')); const blobValue = await window.piSubapp.storage.blobs.get(blob.id); const value = await window.piSubapp.storage.get('e2e'); const records = await window.piSubapp.storage.records.list('runs'); const note = await window.piSubapp.workspace.readText('docs/note.txt'); const network = await window.piSubapp.network.fetch('http://127.0.0.1:__PORT__/', 'GET'); document.title = `${typeof process}|${typeof require}|${typeof window.piSubapp}|${value.ok}|${records.length}|${new TextDecoder().decode(blobValue)}|${note}|${network.body}` })()</script>".replace("__PORT__", String(port))
    await writeFile(path.join(source, "ui/index.html"), ui)
    await writeFile(path.join(source, "service/index.ts"), `window.piSubapp.tools.handle('ping', async () => ({ output: 'service-ok', structuredOutput: { service: 'ok' } })); window.piSubapp.jobs.handle(async (input, job) => { const response = await window.piSubapp.network.fetch('http://127.0.0.1:${port}/', 'GET'); const blob = await window.piSubapp.storage.blobs.put(new TextEncoder().encode('job-blob')); await job.reportProgress({ current: 1, total: 1, message: 'done' }); globalThis.__job = { input, response, blob } })`)
    const registry = createPiRegistry()

    await app.whenReady()
    host = new BrowserWindow({ show: false })
    platform = await SubappPlatform.open({
      dataRoot: root,
      host,
      preload: path.resolve("apps/desktop/dist/preload/subapp.cjs"),
      buildWorker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs"),
      workspaceRoot: workspace,
      registry,
    })
    const diagnosticSource = path.join(workspace, "subapps", "diagnostic-busy")
    await mkdir(path.join(diagnosticSource, "ui"), { recursive: true })
    await mkdir(path.join(diagnosticSource, "service"), { recursive: true })
    await writeFile(path.join(diagnosticSource, "manifest.json"), JSON.stringify({
      formatVersion: 2, apiVersion: 1, packageId: "diagnostic-busy", packageVersion: "1.0.0", name: "Diagnostic busy", description: "诊断并发调用。",
      ui: { entry: "ui/index.html" }, service: { entry: "service/index.js", methods: [{ name: "get_dashboard", allowedCallers: ["ui"], requiredCapabilities: [], inputSchema: { type: "object", properties: {}, additionalProperties: false }, outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } }] }, capabilities: [],
    }))
    await writeFile(path.join(diagnosticSource, "ui/index.html"), `<!doctype html><button id="run">开始</button><p id="status"></p><script>document.querySelector('#run').onclick = async () => { await Promise.allSettled([window.piSubapp.service.call('get_dashboard', {}), window.piSubapp.service.call('get_dashboard', {})]); document.querySelector('#status').textContent = '完成' }</script>`)
    await writeFile(path.join(diagnosticSource, "service/index.ts"), `window.piSubapp.service.handle('get_dashboard', async () => { await new Promise(resolve => setTimeout(resolve, 200)); return { ok: true } })`)
    const diagnostic = await platform.diagnoseSubapp({ source: diagnosticSource, cases: [], uiSteps: [{ action: "click", selector: "#run" }, { action: "textIncludes", selector: "#status", value: "完成" }] })
    assert.equal(diagnostic.runtime.uiServiceCalls, 2)
    assert.equal(diagnostic.runtime.uiServiceErrors, 1)
    assert.deepEqual(diagnostic.runtime.uiServiceFailures, [{ method: "get_dashboard", code: "busy" }])
    assert.deepEqual(diagnostic.runtime.uiSteps.map(step => step.status), ["passed", "passed"])
    const candidate = await platform.buildInstallCandidate({ manifest: manifest(workspaceId), source, trustedSenderId: host.webContents.id })
    const installation = await platform.confirmInstall({ candidateId: candidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["storage.kv", "storage.records", "storage.blobs", "workspace.read", "network.fetch"] })
    assert.equal(installation.state, "ready")
    assert.equal((await platform.installations.get(installation.installationId))?.state, "ready")
    const views = host.contentView.children.filter((view): view is WebContentsView => view instanceof WebContentsView)
    assert.equal(views.length, 2)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(["light", "dark"].includes(await views[0]!.webContents.executeJavaScript("window.__theme")), true)
    const title = await views[0]!.webContents.executeJavaScript("(async () => { await new Promise(resolve => setTimeout(resolve, 50)); return document.title })()")
    assert.equal(title, "undefined|undefined|object|true|1|ok|workspace-ok|network-ok")
    const requestsBefore = networkRequests
    const outbound = await views[0]!.webContents.executeJavaScript(`(async () => {
      const url = 'http://127.0.0.1:${port}/blocked';
      const blocked = element => new Promise(resolve => { element.onload = () => resolve(false); element.onerror = () => resolve(true); document.head.appendChild(element); setTimeout(() => resolve(false), 1000) });
      const image = new Image(); image.src = url;
      const script = document.createElement('script'); script.src = url;
      const style = document.createElement('link'); style.rel = 'stylesheet'; style.href = url;
      const socket = new Promise(resolve => { const ws = new WebSocket('ws://127.0.0.1:${port}/blocked'); ws.onopen = () => { ws.close(); resolve(false) }; ws.onerror = () => resolve(true); setTimeout(() => resolve(false), 1000) });
      return await Promise.all([fetch(url).then(() => false, () => true), blocked(image), blocked(script), blocked(style), socket]);
    })()`)
    assert.deepEqual(outbound, [true, true, true, true, true])
    assert.equal(networkRequests, requestsBefore)
    await platform.openUi(installation.installationId)
    const content = host.getContentBounds()
    assert.deepEqual(views[0]!.getBounds(), { x: 272, y: 8, width: Math.max(1, content.width - 280), height: Math.max(1, content.height - 16) })
    await platform.setWorkspaceSidebarCollapsed(true)
    assert.deepEqual(views[0]!.getBounds(), { x: 72, y: 8, width: Math.max(1, content.width - 80), height: Math.max(1, content.height - 16) })
    await platform.setWorkspaceSidebarCollapsed(false)
    assert.deepEqual(views[0]!.getBounds(), { x: 272, y: 8, width: Math.max(1, content.width - 280), height: Math.max(1, content.height - 16) })
    host.setContentSize(content.width - 100, content.height - 60)
    await new Promise(resolve => setTimeout(resolve, 30))
    const resized = host.getContentBounds()
    assert.deepEqual(views[0]!.getBounds(), { x: 272, y: 8, width: Math.max(1, resized.width - 280), height: Math.max(1, resized.height - 16) })
    assert.deepEqual(await views[0]!.webContents.executeJavaScript("window.__lifecycle"), ["shown", "shown", "shown", "shown"])
    assert.equal(await views[0]!.webContents.executeJavaScript("document.getElementById('pi-host-close')"), null)
    // 上面的 setContentSize 会按工作区重新计算边界，并触发生命周期同步；这里只验证视图仍处于 shown。
    platform.closeUi(installation.installationId)
    assert.deepEqual(views[0]!.getBounds(), { x: 0, y: 0, width: 1, height: 1 })
    assert.deepEqual(await views[0]!.webContents.executeJavaScript("window.__lifecycle"), ["shown", "shown", "shown", "shown", "hidden"])
    const tool = registry.snapshot().tools().find(entry => entry.tool.name === "user.runtime-e2e.ping")?.tool
    assert.notEqual(tool, undefined)
    const response = await tool!.execute({}, {} as never, BACKGROUND_CONTEXT)
    assert.deepEqual(response.structuredOutput, { ok: true, result: { service: "ok" } })
    const job = await platform.enqueueJob(installation.installationId, { source: "e2e" })
    await waitFor(async () => (await platform!.jobs.get(job.jobId))?.state === "succeeded")
    assert.deepEqual((await platform.jobs.get(job.jobId))?.progress, { current: 1, total: 1, message: "done" })
    assert.deepEqual(await views[1]!.webContents.executeJavaScript("globalThis.__job"), { input: { source: "e2e" }, response: { status: 200, body: "network-ok" }, blob: { id: (await views[1]!.webContents.executeJavaScript("globalThis.__job.blob.id")), bytes: 8 } })
    assert.equal(platform.jobResources.usage(job.jobId).networkBytes, 10)
    assert.equal(platform.jobResources.usage(job.jobId).blobBytes, 8)
    views[1]!.webContents.forcefullyCrashRenderer()
    await waitFor(async () => (await platform!.installations.get(installation.installationId))?.state === "failed")
    assert.equal(registry.snapshot().tools().some(entry => entry.tool.name === "user.runtime-e2e.ping"), false)

    const second = await platform.buildInstallCandidate({ manifest: { ...manifest(workspaceId), packageVersion: "1.0.1" }, source, trustedSenderId: host.webContents.id })
    const secondInstallation = await platform.confirmInstall({ candidateId: second.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["storage.kv", "storage.records", "storage.blobs", "workspace.read", "network.fetch"] })
    const migration = await platform.buildInstallCandidate({ manifest: { ...manifest(workspaceId), packageVersion: "1.0.2", storageSchemaVersion: 1 }, source, trustedSenderId: host.webContents.id })
    await assert.rejects(async () => await platform!.upgradeFromCandidate({ installationId: secondInstallation.installationId, candidateId: migration.candidateId, trustedSenderId: host!.webContents.id }), /缺少从 schema 0 到 1 的迁移/)
    const upgrade = await platform.buildInstallCandidate({ manifest: { ...manifest(workspaceId), packageVersion: "1.0.3" }, source, trustedSenderId: host.webContents.id })
    const upgraded = await platform.upgradeFromCandidate({ installationId: secondInstallation.installationId, candidateId: upgrade.candidateId, trustedSenderId: host.webContents.id })
    assert.equal(upgraded.packageVersion, "1.0.3")
    assert.equal(upgraded.state, "ready")
    const expanded = await platform.buildInstallCandidate({ manifest: { ...manifest(workspaceId), packageVersion: "1.0.4", capabilities: [...manifest(workspaceId).capabilities, { name: "system.notify", required: false, reason: "通知用户。" }] }, source, trustedSenderId: host.webContents.id })
    await assert.rejects(async () => await platform!.upgradeFromCandidate({ installationId: secondInstallation.installationId, candidateId: expanded.candidateId, trustedSenderId: host!.webContents.id }), /重新确认/)
    await platform.revokeCapabilities(secondInstallation.installationId, ["network.fetch"])
    assert.equal((await platform.installations.get(secondInstallation.installationId))?.state, "disabled")
    await platform.enableInstallation(secondInstallation.installationId)
    assert.equal((await platform.installations.get(secondInstallation.installationId))?.state, "ready")
    await platform.disableInstallation(secondInstallation.installationId)
    assert.equal((await platform.installations.get(secondInstallation.installationId))?.state, "disabled")
    assert.equal(registry.snapshot().tools().some(entry => entry.tool.name === "user.runtime-e2e.ping"), false)
    const firstSession = session.fromPartition(`persist:subapp-${installation.installationId}`)
    const secondSession = session.fromPartition(`persist:subapp-${secondInstallation.installationId}`)
    await firstSession.cookies.set({ url: "https://example.com", name: "login", value: "first" })
    await secondSession.cookies.set({ url: "https://example.com", name: "login", value: "second" })
    await platform.uninstallInstallation(installation.installationId)
    assert.equal(await platform.installations.get(installation.installationId), undefined)
    await assert.rejects(access(path.join(root, "subapps", "installations", installation.installationId)))
    assert.equal(await platform.jobs.get(job.jobId), undefined)
    assert.equal((await firstSession.cookies.get({ name: "login" })).length, 0)
    assert.equal((await secondSession.cookies.get({ name: "login" }))[0]?.value, "second")
    assert.equal((await platform.installations.get(secondInstallation.installationId))?.state, "disabled")
    await platform.enableInstallation(secondInstallation.installationId)
    await platform.openUi(secondInstallation.installationId)
    await platform.uninstallInstallation(secondInstallation.installationId)
    assert.equal(await platform.installations.get(secondInstallation.installationId), undefined)
    assert.equal(host.contentView.children.filter((view): view is WebContentsView => view instanceof WebContentsView).length, 0)
    await assert.rejects(async () => await platform!.uninstallInstallation("../escape"), /格式无效/)
    console.log("✓ M1 Runtime E2E｜安装、运行、隔离和卸载通过")
  } catch (error) {
    console.error("M1 Runtime E2E 失败", error)
    exitCode = 1
  } finally {
    clearTimeout(deadline)
    await platform?.close()
    host?.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
    app.exit(exitCode)
  }
}

void run()
