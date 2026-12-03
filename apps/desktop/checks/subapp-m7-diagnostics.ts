import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SubappDiagnostics } from "../src/main/subapps/diagnostics.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m7-diag-"))
  try {
    const audit = path.join(root, "subapps", "audit"); await mkdir(audit, { recursive: true })
    await writeFile(path.join(audit, "sdk.jsonl"), '{"at":1,"installationId":"alpha","operation":"network.fetch","payloadKeys":["url"],"outcome":"allowed"}\n{"at":2,"installationId":"beta","secret":"must-not-be-returned-by-filter"}\n')
    const diagnostics = new SubappDiagnostics(root)
    assert.deepEqual(await diagnostics.list({ kind: "sdk", installationId: "alpha" }), [{ at: 1, installationId: "alpha", operation: "network.fetch", payloadKeys: ["url"], outcome: "allowed" }])
    console.log("✓ M7 Diagnostics｜有界、按 installation 的脱敏审计查询通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M7 Diagnostics 失败", error); process.exitCode = 1 })
