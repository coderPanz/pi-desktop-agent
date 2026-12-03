import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { createModelRegistry, PROVIDER_ID } from "@pi/core"
import { SubappAiSessionManager } from "../src/main/subapps/ai-session-manager.ts"
import { createIsolatedHarnessRunner } from "../src/main/subapps/ai-service.ts"

const provider = PROVIDER_ID
const modelId = process.env.ANTHROPIC_MODEL

const run = async (): Promise<void> => {
  if (modelId === undefined || process.env.ANTHROPIC_API_KEY === undefined)
    throw new Error("环境验收需要 Desktop Gateway 配置：ANTHROPIC_MODEL 与 ANTHROPIC_API_KEY；不会回退到主 Agent 或使用 PI_PROVIDER / DEEPSEEK 配置。")
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m3-provider-"))
  const sessions = new SubappAiSessionManager({ dataRoot: root, models: createModelRegistry() })
  try {
    const session = await sessions.openSession({ installationId: "provider-e2e", name: "default", profile: "analysis" })
    const runner = createIsolatedHarnessRunner(sessions, { provider, modelId })
    const result = await runner.run({ sessionId: session.sessionId, prompt: "只回复：subapp-ai-ok", profile: "analysis", allowedTools: [], signal: new AbortController().signal })
    assert.match(result.output, /subapp-ai-ok/i)
    assert.ok(result.chargedTokens > 0, "真实 Provider 必须返回正数 token usage")
    assert.deepEqual(session.toolNames, [])
    console.log("✓ M3 Provider E2E｜独立 Subapp Harness 调用真实模型且未继承宿主工具通过")
  } finally {
    await sessions.close()
    await rm(root, { recursive: true, force: true })
  }
}
void run().catch(error => { console.error("M3 Provider E2E 失败", error); process.exitCode = 1 })
