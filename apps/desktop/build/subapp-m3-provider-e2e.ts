import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { SubappAiSessionManager } from "../src/main/subapps/ai-session-manager.ts"
import { createIsolatedHarnessRunner } from "../src/main/subapps/ai-service.ts"

const provider = process.env.PI_PROVIDER
const modelId = process.env.PI_MODEL

const run = async (): Promise<void> => {
  if (provider === undefined || modelId === undefined || process.env.DEEPSEEK_API_KEY === undefined)
    throw new Error("环境验收需要 PI_PROVIDER、PI_MODEL 与 DEEPSEEK_API_KEY；不会回退到主 Agent。")
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m3-provider-"))
  const sessions = new SubappAiSessionManager({ dataRoot: root })
  try {
    const session = await sessions.openSession({ installationId: "provider-e2e", name: "default", profile: "analysis" })
    const runner = createIsolatedHarnessRunner(sessions, { provider, modelId })
    const result = await runner.run({ sessionId: session.sessionId, prompt: "只回复：subapp-ai-ok", profile: "analysis", allowedTools: [], signal: new AbortController().signal })
    assert.match(result.output, /subapp-ai-ok/i)
    assert.deepEqual(session.toolNames, [])
    console.log("✓ M3 Provider E2E｜独立 Subapp Harness 调用真实模型且未继承宿主工具通过")
  } finally {
    await sessions.close()
    await rm(root, { recursive: true, force: true })
  }
}
void run().catch(error => { console.error("M3 Provider E2E 失败", error); process.exitCode = 1 })
