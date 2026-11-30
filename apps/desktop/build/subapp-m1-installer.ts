import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappPackageManifest } from "@pi/shared-types"
import { SubappInstallationStore } from "../src/main/subapps/installation-store.ts"
import { SubappInstaller } from "../src/main/subapps/installer.ts"
import { SubappInstallCandidateStore } from "../src/main/subapps/package-store.ts"

const manifest: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, packageId: "confirm-test", packageVersion: "1.0.0", name: "确认测试", description: "确认。", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [{ name: "workspace.read", required: true, reason: "读取。" }, { name: "network.fetch", required: false, reason: "请求。" }] }
const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m1-installer-"))
  try {
    const candidates = new SubappInstallCandidateStore()
    const candidate = candidates.create({ packageHash: "hash", trust: { status: "unsigned" }, manifest, trustedSenderId: 1, ttlMs: 1_000, now: 1 })
    const installer = new SubappInstaller({ candidates, installations: new SubappInstallationStore(root) })
    await assert.rejects(async () => await installer.confirm({ candidateId: candidate.candidateId, trustedSenderId: 1, grantedCapabilities: [], now: 2 }), /必须授予/)
    const installation = await installer.confirm({ candidateId: candidate.candidateId, trustedSenderId: 1, grantedCapabilities: ["workspace.read"], now: 3 })
    assert.deepEqual(installation.grant.capabilities, ["workspace.read"])
    assert.deepEqual(installation.grant.scopedCapabilities, [{ name: "workspace.read", scopes: [] }])
    await assert.rejects(async () => await installer.confirm({ candidateId: candidate.candidateId, trustedSenderId: 1, grantedCapabilities: ["workspace.read"], now: 4 }), /只能确认一次/)
    console.log("✓ M1 Installer｜候选 sender、必需授权、最小 grant 与单次确认通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M1 Installer 失败", error); process.exitCode = 1 })
