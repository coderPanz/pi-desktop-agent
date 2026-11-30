import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { SubappAiRunGovernor } from "../src/main/subapps/ai-run-governor.ts"
import { SubappAiService } from "../src/main/subapps/ai-service.ts"
import { SubappAiSessionManager } from "../src/main/subapps/ai-session-manager.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m3-service-"))
  try {
    const service = new SubappAiService({
      sessions: new SubappAiSessionManager({ dataRoot: root }),
      governor: new SubappAiRunGovernor(),
      runner: {
        async run(input) {
          assert.deepEqual(input.allowedTools, ["workspace.read"])
          return { output: `ok:${input.prompt}`, chargedTokens: 3 }
        },
      },
    })
    assert.deepEqual(await service.run({ installationId: "alpha", sessionName: "default", profile: "coding-readonly", prompt: "hello", grantedCapabilities: ["workspace.read"] }), { output: "ok:hello", chargedTokens: 3 })
    console.log("✓ M3 AI Service｜独立 session、governor lease 与 scoped tool snapshot 通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M3 AI Service 失败", error); process.exitCode = 1 })
