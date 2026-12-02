import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappGrant } from "@pi/shared-types"

import { SubappInstallationStore } from "../src/main/subapps/installation-store.ts"
import { SubappRuntimeManager, type SubappRuntimeFactory } from "../src/main/subapps/runtime-manager.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-runtime-"))
  const installationId = "runtime-installation"
  const grant: SubappGrant = { installationId, packageId: "demo", packageVersion: "1.0.0", grantedAt: 1, capabilities: [], scopedCapabilities: [] }
  let starts = 0
  let stops = 0
  let uiAttempts = 0
  const factory: SubappRuntimeFactory = {
    async create() {
      return {
        async start() { starts += 1 },
        async stop() { stops += 1 },
        setUiVisible() {
          uiAttempts += 1
          if (uiAttempts === 1) throw new Error("Object has been destroyed")
        },
      }
    },
  }
  try {
    const installations = new SubappInstallationStore(root)
    await installations.create({ installationId, packageId: "demo", packageVersion: "1.0.0", packageHash: "hash", grant, now: 1 })
    const manager = new SubappRuntimeManager({ installations, factory })
    assert.equal((await manager.start(installationId)).service, "ready")
    assert.equal(starts, 1)
    assert.equal((await installations.get(installationId))?.state, "ready")
    await manager.showUi(installationId, { x: 0, y: 0, width: 800, height: 600 })
    assert.equal(starts, 2)
    assert.equal(stops, 1)
    assert.equal(uiAttempts, 2)
    assert.equal((await installations.get(installationId))?.state, "ready")
    await manager.disable(installationId)
    assert.equal(stops, 2)
    assert.equal((await installations.get(installationId))?.state, "disabled")
    await manager.start(installationId)
    await manager.stopAll()
    assert.equal(starts, 3)
    assert.equal(stops, 3)
    assert.equal((await installations.get(installationId))?.state, "disabled")
    console.log("✓ M1 Runtime Manager｜启动、失效 UI 重建、禁用与状态收敛通过")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("M1 Runtime Manager 失败", error)
  process.exitCode = 1
})
