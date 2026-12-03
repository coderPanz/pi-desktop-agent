import assert from "node:assert/strict"
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappPackageManifest } from "@pi/shared-types"
import { SubappPackageBuilder } from "../src/main/subapps/package-builder.ts"

const manifest: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, packageId: "isolated-builder", packageVersion: "1.0.0", name: "隔离构建", description: "验证禁网构建。", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [] }
const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-builder-"))
  const source = path.join(root, "source")
  try {
    await mkdir(path.join(source, "ui"), { recursive: true }); await mkdir(path.join(source, "service"), { recursive: true })
    await writeFile(path.join(source, "ui/index.html"), "<main>isolated builder</main>")
    await writeFile(path.join(source, "service/index.ts"), "globalThis.serviceReady = true")
    await writeFile(path.join(root, "outside"), "outside")
    await symlink(path.join(root, "outside"), path.join(source, "ui/link"))
    await assert.rejects(async () => await new SubappPackageBuilder({ dataRoot: root }).buildAndPublish(manifest, source), /符号链接/)
    await rm(path.join(source, "ui/link"))
    await link(path.join(root, "outside"), path.join(source, "ui/hardlink"))
    await assert.rejects(async () => await new SubappPackageBuilder({ dataRoot: root }).buildAndPublish(manifest, source), /硬链接/)
    await rm(path.join(source, "ui/hardlink"))
    const published = await new SubappPackageBuilder({ dataRoot: root }).buildAndPublish(manifest, source)
    assert.match(published.packageHash, /^[a-f0-9]{64}$/)
    console.log("✓ M1 Package Builder｜禁网 Seatbelt worker 构建并发布不可变 bundle 通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M1 Package Builder 失败", error); process.exitCode = 1 })
