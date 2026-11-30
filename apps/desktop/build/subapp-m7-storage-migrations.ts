import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SubappStorageMigrations } from "../src/main/subapps/storage-migrations.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m7-migrate-"))
  try {
    const migrations = new SubappStorageMigrations(root)
    let context: unknown
    await migrations.migrate({ installationId: "alpha", targetVersion: 2, run: async value => { context = value } })
    assert.deepEqual(context, { installationId: "alpha", fromVersion: 0, toVersion: 2 })
    assert.equal(await migrations.version("alpha"), 2)
    await assert.rejects(async () => await migrations.migrate({ installationId: "alpha", targetVersion: 1, run: async () => {} }), /不允许降级/)
    console.log("✓ M7 Storage Migration｜installation 隔离 marker 与单调 schema 迁移通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M7 Storage Migration 失败", error); process.exitCode = 1 })
