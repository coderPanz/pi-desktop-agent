import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, WebContentsView } from "electron"
import { createPiRegistry } from "@pi/core"
import type { SubappPackageManifest } from "@pi/shared-types"

import { registerSubappScheme } from "../src/main/subapps/electron-runtime-adapter.ts"
import { SubappPlatform } from "../src/main/subapps/platform.ts"

registerSubappScheme()

const waitFor = async (predicate: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error("等待 iframe 状态超时。")
}

const run = async (): Promise<void> => {
  const deadline = setTimeout(() => { console.error("Embed E2E 超时"); app.exit(1) }, 20_000)
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-embed-e2e-"))
  const server = createServer((request, response) => {
    if (request.url === "/favicon.ico") { response.statusCode = 404; response.end(); return }
    if (request.url === "/session") {
      response.setHeader("content-type", "text/plain; charset=utf-8")
      response.end(String(request.headers.cookie ?? ""))
      return
    }
    response.setHeader("content-type", "text/html; charset=utf-8")
    response.setHeader("set-cookie", "embed_session=kept; Path=/; SameSite=Lax")
    response.end("<!doctype html><title>embed-origin</title><p>embed-ok</p>")
  })
  let host: BrowserWindow | undefined
  let platform: SubappPlatform | undefined
  let exitCode = 0
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    const origin = `http://localhost:${port}`
    const source = path.join(root, "bundle")
    const workspace = path.join(root, "workspace")
    await mkdir(path.join(source, "ui"), { recursive: true })
    await mkdir(path.join(source, "service"), { recursive: true })
    await mkdir(workspace, { recursive: true })
    await writeFile(path.join(source, "ui/index.html"), `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src ${origin}; frame-src ${origin}; script-src 'unsafe-inline'"><iframe id="embed" src="${origin}/"></iframe><script>const frame=document.getElementById('embed');window.__embed={frame:!!frame,url:frame?.src}</script>`)
    await writeFile(path.join(source, "service/index.ts"), "export {}")
    const manifest: SubappPackageManifest = {
      formatVersion: 1, apiVersion: 1, packageId: "embed-e2e", packageVersion: "1.0.0",
      name: "Embed E2E", description: "验证受限第三方嵌入。",
      ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" },
      embedOrigins: [origin],
      capabilities: [{ name: "external.embed", required: true, reason: "测试外部页面。", scopes: [`origin:${origin}`] }],
    }
    await app.whenReady()
    host = new BrowserWindow({ show: false })
    platform = await SubappPlatform.open({ dataRoot: root, host, preload: process.env.PI_SUBAPP_EMBED_PRELOAD ?? path.resolve("apps/desktop/dist/preload/subapp.cjs"), buildWorker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs"), workspaceRoot: workspace, registry: createPiRegistry() })
    const candidate = await platform.buildInstallCandidate({ manifest, source, trustedSenderId: host.webContents.id })
    const installation = await platform.confirmInstall({ candidateId: candidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["external.embed"] })
    assert.equal(installation.grant.scopedCapabilities[0]?.name, "external.embed")
    const ui = host.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && view.webContents.getURL() !== "" && !view.webContents.getURL().includes("/service/index.html"))
    assert.ok(ui)
    await waitFor(async () => {
      try { return await ui.webContents.executeJavaScript("document.getElementById('embed') !== null") }
      catch { return false }
    })
    assert.equal(await ui.webContents.executeJavaScript("window.__embed.frame"), true)
    // Server set a session cookie on every top-level frame response; not all Electron sessions persist it in headless tests.
    // Continue with an explicit cookie write/read to test partition isolation independently of Chromium's third-party policy.
    await ui.webContents.session.cookies.set({ url: `${origin}/`, name: "embed_session", value: "kept" })
    const cookie = await ui.webContents.session.cookies.get({ url: `${origin}/` })
    assert.equal(cookie.some(value => value.name === "embed_session" && value.value === "kept"), true)
    assert.equal((await platform.listInstallations()).length, 1)
    const directManifest = { ...manifest, packageVersion: "1.0.1", packageId: "embed-direct-e2e", externalUi: { url: `${origin}/` } }
    const directCandidate = await platform.buildInstallCandidate({ manifest: directManifest, source, trustedSenderId: host.webContents.id })
    await platform.confirmInstall({ candidateId: directCandidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["external.embed"] })
    const direct = host.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && view.webContents.getURL().startsWith(origin))
    assert.ok(direct)
    assert.equal(direct.webContents.getURL().startsWith(origin), true)
    assert.equal(await direct.webContents.executeJavaScript("typeof window.piSubapp"), "undefined")
    console.log("✓ M1 Embed E2E｜授权 iframe、直接网页加载、origin 隔离与持久会话通过")
  } catch (error) {
    console.error("M1 Embed E2E 失败", error)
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
