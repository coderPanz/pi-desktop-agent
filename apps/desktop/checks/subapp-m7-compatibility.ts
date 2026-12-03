import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappPackageManifest } from "@pi/shared-types"
import { SubappPackageStore } from "../src/main/subapps/package-store.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m7-"))
  try {
    const bundle = path.join(root, "bundle")
    await mkdir(path.join(bundle, "ui"), { recursive: true }); await mkdir(path.join(bundle, "service"), { recursive: true })
    await writeFile(path.join(bundle, "ui/index.html"), "<!doctype html>"); await writeFile(path.join(bundle, "service/index.js"), "")
    const manifest: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, minimumHostVersion: "0.1.0", storageSchemaVersion: 1, packageId: "compat", packageVersion: "1.0.0", name: "Compat", description: "验证兼容性", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [] }
    await new SubappPackageStore(root).publish(manifest, bundle)
    await assert.rejects(async () => await new SubappPackageStore(root).publish({ ...manifest, packageVersion: "1.0.1", minimumHostVersion: "bad" }, bundle), /minimumHostVersion/)
    console.log("✓ M7 Compatibility｜Host / storage schema 版本契约与失败关闭通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M7 Compatibility 失败", error); process.exitCode = 1 })
