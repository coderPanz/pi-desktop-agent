import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappPackageManifest } from "@pi/shared-types"

import { SubappInstallCandidateStore, SubappPackageError, SubappPackageStore } from "../src/main/subapps/package-store.ts"

const manifest: SubappPackageManifest = {
  formatVersion: 1,
  apiVersion: 1,
  packageId: "workspace-summary",
  packageVersion: "1.0.0",
  name: "工作区摘要",
  description: "读取授权工作区并生成摘要。",
  ui: { entry: "ui/index.html" },
  service: { entry: "service/index.js" },
  capabilities: [{ name: "workspace.read", required: true, reason: "读取用户选择的摘要文件。" }],
}

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-package-"))
  const source = path.join(root, "source")
  try {
    await mkdir(path.join(source, "ui"), { recursive: true })
    await mkdir(path.join(source, "service"), { recursive: true })
    await writeFile(path.join(source, "ui/index.html"), "<main>Subapp UI</main>")
    await writeFile(path.join(source, "service/index.js"), "window.piSubappService.ready({})")

    const store = new SubappPackageStore(root)
    const first = await store.publish(manifest, source)
    const second = await store.publish(manifest, source)
    assert.equal(second.packageHash, first.packageHash)
    assert.match(first.directory, /subapps\/packages\/workspace-summary\/versions\/1\.0\.0$/)

    await writeFile(path.join(source, "service/index.js"), "window.piSubappService.ready({ changed: true })")
    await assert.rejects(
      async () => await store.publish(manifest, source),
      error => error instanceof SubappPackageError,
    )

    const candidates = new SubappInstallCandidateStore()
    const candidate = candidates.create({ packageHash: first.packageHash, trust: first.trust, manifest, trustedSenderId: 42, ttlMs: 1_000, now: 10 })
    await assert.rejects(async () => candidates.consume(candidate.candidateId, 7, 11), /可信 sender/)
    assert.equal(candidates.consume(candidate.candidateId, 42, 11).consumedAt, 11)
    await assert.rejects(async () => candidates.consume(candidate.candidateId, 42, 12), /只能确认一次/)
    console.log("✓ M1 Package Store｜静态 bundle、内容 hash、不可变版本与单次 sender token 通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("M1 Package Store 失败", error)
  process.exitCode = 1
})
