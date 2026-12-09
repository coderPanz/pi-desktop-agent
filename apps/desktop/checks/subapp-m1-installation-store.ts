import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappGrant } from "@pi/shared-types"

import { SubappInstallationStore } from "../src/main/subapps/installation-store.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-installation-"))
  const installationId = "m1-installation"
  const grant: SubappGrant = {
    installationId,
    packageId: "workspace-summary",
    packageVersion: "1.0.0",
    grantedAt: 1,
    capabilities: ["workspace.read"],
    scopedCapabilities: [{ name: "workspace.read", scopes: ["workspace:demo", "docs"] }],
  }
  try {
    const store = new SubappInstallationStore(root)
    await store.create({ installationId, packageId: "workspace-summary", packageVersion: "1.0.0", packageHash: "hash-v1", grant, now: 1 })
    assert.equal((await store.transition(installationId, "starting", 2)).state, "starting")
    assert.equal((await store.transition(installationId, "ready", 3)).state, "ready")
    const renamed = await store.rename(installationId, "  我的工作台  ", 3)
    assert.equal(renamed.displayName, "我的工作台")
    assert.equal(renamed.packageId, "workspace-summary")
    assert.equal((await new SubappInstallationStore(root).get(installationId))?.displayName, "我的工作台", "显示名称应在重启后保留")
    await assert.rejects(async () => await store.rename(installationId, "  "), /应用名称/)
    await assert.rejects(async () => await store.rename(installationId, "a".repeat(81)), /应用名称/)
    await assert.rejects(async () => await store.rename(installationId, "第一行\n第二行"), /应用名称/)
    const upgrading = await store.beginUpgrade(installationId, { packageVersion: "1.1.0", packageHash: "hash-v2" }, 4)
    assert.equal(upgrading.state, "upgrading")
    assert.equal(upgrading.rollback?.packageVersion, "1.0.0")
    assert.equal(upgrading.displayName, "我的工作台")
    const rollback = await store.rollback(installationId, 5)
    assert.equal(rollback.displayName, "我的工作台")
    assert.deepEqual(
      { state: rollback.state, version: rollback.packageVersion, hash: rollback.packageHash, rollback: rollback.rollback },
      { state: "ready", version: "1.0.0", hash: "hash-v1", rollback: undefined },
    )
    await store.transition(installationId, "disabled", 6)
    assert.equal((await new SubappInstallationStore(root).get(installationId))?.state, "disabled")
    await assert.rejects(async () => await store.transition(installationId, "ready", 7), /不允许/)
    await store.removeMetadata(installationId)
    assert.equal(await store.get(installationId), undefined)
    console.log("✓ M1 Installation Store｜状态迁移、重启恢复、升级回滚与删除元数据通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("M1 Installation Store 失败", error)
  process.exitCode = 1
})
