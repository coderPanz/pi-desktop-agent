import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { app, BrowserWindow, WebContentsView } from "electron"
import type { SubappPackageManifest } from "@pi/shared-types"

import { registerSubappScheme } from "../src/main/subapps/electron-runtime-adapter.ts"
import { SubappPlatform } from "../src/main/subapps/platform.ts"

registerSubappScheme()

const manifest: SubappPackageManifest = {
  formatVersion: 1, apiVersion: 1, packageId: "runtime-e2e", packageVersion: "1.0.0",
  name: "Runtime E2E", description: "验证正式隔离 Runtime。",
  ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [],
}

const run = async (): Promise<void> => {
  const deadline = setTimeout(() => { console.error("M1 Runtime E2E 超时"); app.exit(1) }, 20_000)
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-runtime-e2e-"))
  let host: BrowserWindow | undefined
  let platform: SubappPlatform | undefined
  let exitCode = 0
  try {
    const source = path.join(root, "bundle")
    await mkdir(path.join(source, "ui"), { recursive: true })
    await mkdir(path.join(source, "service"), { recursive: true })
    await writeFile(path.join(source, "ui/index.html"), "<!doctype html><script>document.title = `${typeof process}|${typeof require}|${typeof window.piSubapp}`</script>")
    await writeFile(path.join(source, "service/index.ts"), "globalThis.__serviceStarted = true")

    await app.whenReady()
    host = new BrowserWindow({ show: false })
    platform = await SubappPlatform.open({
      dataRoot: root,
      host,
      preload: path.resolve("apps/desktop/dist/preload/subapp.cjs"),
      buildWorker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs"),
    })
    const candidate = await platform.buildInstallCandidate({ manifest, source, trustedSenderId: host.webContents.id })
    const installation = await platform.confirmInstall({ candidateId: candidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: [] })
    assert.equal(installation.state, "ready")
    assert.equal((await platform.installations.get(installation.installationId))?.state, "ready")
    const views = host.contentView.children.filter((view): view is WebContentsView => view instanceof WebContentsView)
    assert.equal(views.length, 2)
    const title = await views[0]!.webContents.executeJavaScript("document.title")
    assert.equal(title, "undefined|undefined|object")
    await platform.runtimes.disable(installation.installationId)
    assert.equal((await platform.installations.get(installation.installationId))?.state, "disabled")
    console.log("✓ M1 Runtime E2E｜不可变 package → installation → sandboxed UI/Service Runtime → 禁用通过")
  } catch (error) {
    console.error("M1 Runtime E2E 失败", error)
    exitCode = 1
  } finally {
    clearTimeout(deadline)
    await platform?.close()
    host?.destroy()
    await rm(root, { recursive: true, force: true })
    app.exit(exitCode)
  }
}

void run()
