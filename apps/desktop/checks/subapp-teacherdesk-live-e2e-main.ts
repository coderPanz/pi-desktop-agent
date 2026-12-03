import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, WebContentsView } from "electron"
import { createPiRegistry } from "@pi/core"
import type { SubappPackageManifest } from "@pi/shared-types"

import { registerSubappScheme } from "../src/main/subapps/electron-runtime-adapter.ts"
import { SubappPlatform } from "../src/main/subapps/platform.ts"

registerSubappScheme()

const run = async (): Promise<void> => {
  const timeout = setTimeout(() => { console.error("TeacherDesk Live E2E 超时"); app.exit(1) }, 45_000)
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-teacherdesk-live-"))
  let host: BrowserWindow | undefined
  let platform: SubappPlatform | undefined
  let exitCode = 0
  try {
    const source = path.resolve("subapps/teacherdesk")
    const workspace = path.join(root, "workspace")
    const manifest = JSON.parse(await readFile(path.join(source, "manifest.json"), "utf8")) as SubappPackageManifest
    await app.whenReady()
    host = new BrowserWindow({ show: false })
    platform = await SubappPlatform.open({ dataRoot: root, host, preload: process.env.PI_SUBAPP_EMBED_PRELOAD ?? path.resolve("apps/desktop/dist/preload/subapp.cjs"), buildWorker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs"), workspaceRoot: workspace, registry: createPiRegistry() })
    const candidate = await platform.buildInstallCandidate({ manifest, source, trustedSenderId: host.webContents.id })
    await platform.confirmInstall({ candidateId: candidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["external.embed"] })
    const ui = host.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && !view.webContents.getURL().includes("/service/index.html"))
    assert.ok(ui)
    const deadline = Date.now() + 20_000
    let currentUrl = ui.webContents.getURL()
    while (Date.now() < deadline) {
      currentUrl = ui.webContents.getURL()
      if (currentUrl.startsWith("https://teacherdesk-test.wen-su.com/teacherdesktest") || currentUrl.startsWith("https://sso.100tal.com/")) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(currentUrl.startsWith("pi-subapp://"), false)
    assert.equal(currentUrl.startsWith("https://teacherdesk-test.wen-su.com/teacherdesktest") || currentUrl.startsWith("https://sso.100tal.com/"), true)
    const cookies = await ui.webContents.session.cookies.get({})
    assert.equal(Array.isArray(cookies), true)
    assert.equal(await ui.webContents.executeJavaScript("typeof window.piSubapp"), "undefined")
    console.log(`✓ TeacherDesk Live E2E｜顶层浏览器页面已加载：${new URL(currentUrl).origin}`)
    // 登录页的扫码组件是独立跨域 iframe，必须验证它真正完成导航，不能只检查外层页面。
    const qrDeadline = Date.now() + 20_000
    let qrFrameLoaded = false
    let qrGraphicLoaded = false
    while (Date.now() < qrDeadline) {
      const qrFrame = ui.webContents.mainFrame.framesInSubtree.find(frame => {
        try { return new URL(frame.url).origin === "https://yach-work.zhiyinlou.com" }
        catch { return false }
      })
      qrFrameLoaded = qrFrame !== undefined
      if (qrFrame !== undefined) {
        try {
          qrGraphicLoaded = await qrFrame.executeJavaScript("Boolean(document.querySelector('canvas, img[src^=\"data:image\"]'))") as boolean
        } catch { /* 导航仍在进行。 */ }
      }
      if (qrGraphicLoaded) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(qrFrameLoaded, true, "SSO 扫码 iframe 未加载")
    assert.equal(qrGraphicLoaded, true, "SSO 扫码图像未显示")
    console.log("✓ TeacherDesk Live E2E｜SSO 扫码图像已加载")
  } catch (error) {
    console.error("TeacherDesk Live E2E 失败", error)
    exitCode = 1
  } finally {
    clearTimeout(timeout)
    await platform?.close()
    host?.destroy()
    await rm(root, { recursive: true, force: true })
    app.exit(exitCode)
  }
}

void run()
