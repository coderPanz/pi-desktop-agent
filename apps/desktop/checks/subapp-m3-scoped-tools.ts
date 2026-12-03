import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { CapabilityBroker } from "../src/main/subapps/capability-broker.ts"
import { createScopedCodingToolProxies } from "../src/main/subapps/scoped-tool-proxies.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m3-proxy-"))
  try {
    await writeFile(path.join(root, "note.txt"), "readonly")
    const broker = new CapabilityBroker({ installationId: "alpha", workspaceId: "workspace", workspaceRoot: root, requested: { contexts: ["agent"], files: { workspaceRead: true } }, grant: { contexts: ["agent"], files: { workspaceRead: true } }, policy: { contexts: ["agent"], files: { workspaceRead: true } } })
    const proxies = createScopedCodingToolProxies({ allowedTools: ["workspace.read"], broker, context: { installationId: "alpha", workspaceId: "workspace", source: "agent" } })
    assert.equal(await proxies.readWorkspace?.("note.txt"), "readonly")
    assert.equal(proxies.writeWorkspace, undefined)
    assert.equal(proxies.runCommand, undefined)
    console.log("✓ M3 Scoped Tools｜仅 Host proxy 且经 Capability Broker 读取工作区通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M3 Scoped Tools 失败", error); process.exitCode = 1 })
