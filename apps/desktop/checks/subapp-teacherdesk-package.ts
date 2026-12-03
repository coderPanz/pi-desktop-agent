import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappPackageManifest } from "@pi/shared-types"

import { SubappPackageBuilder } from "../src/main/subapps/package-builder.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-teacherdesk-package-"))
  try {
    const source = path.resolve("subapps/teacherdesk")
    const manifest = JSON.parse(await readFile(path.join(source, "manifest.json"), "utf8")) as SubappPackageManifest
    const published = await new SubappPackageBuilder({ dataRoot: root, worker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs") }).buildAndPublish(manifest, source)
    assert.equal(manifest.packageId, "teacherdesk")
    assert.deepEqual(manifest.embedOrigins, ["https://teacherdesk-test.wen-su.com", "https://yach-work.zhiyinlou.com"])
    assert.equal(await readFile(path.join(published.directory, "ui/index.html"), "utf8").then(value => value.includes("https://teacherdesk-test.wen-su.com/teacherdesktest#/myClass")), true)
    console.log("✓ TeacherDesk Subapp｜清单、受限 origin 与静态 UI 构建通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("TeacherDesk Subapp 构建失败", error)
  process.exitCode = 1
})
