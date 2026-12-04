import type { SubappCapabilityName } from "@pi/shared-types"
import type { ModelRef } from "@earendil-works/pi-durable"

import type { SubappAiProfile, SubappAiSessionManager } from "./ai-session-manager.ts"
import type { SubappAiRunGovernor } from "./ai-run-governor.ts"
import { scopedCodingTools } from "./scoped-coding-tools.ts"

export interface SubappAiRunner {
  run(input: { sessionId: string; prompt: string; profile: SubappAiProfile; allowedTools: readonly string[]; signal: AbortSignal; readWorkspace?: (path: string, signal: AbortSignal) => Promise<string> }): Promise<{ output: string; chargedTokens: number }>
}

/** 独立 Harness Runner：模型配置可复用，但 Conversation / Registry / Storage 绝不复用主 Agent。 */
export const createIsolatedHarnessRunner = (sessions: SubappAiSessionManager, model: ModelRef): SubappAiRunner => ({
  async run(input) {
    const [installationId, sessionName] = input.sessionId.replace(/^subapp:/, "").split(":")
    if (installationId === undefined || sessionName === undefined) throw new Error("Subapp AI sessionId 无效。")
    return await sessions.runPrompt({ installationId, name: sessionName, model, prompt: input.prompt, signal: input.signal, ...(input.allowedTools.includes("workspace.read") && input.readWorkspace !== undefined ? { readWorkspace: input.readWorkspace } : {}) })
  },
})

/** Service Runtime 的 Host AI 入口；runner 不可用时调用方必须拒绝，不能借用主 Agent。 */
export class SubappAiService {
  constructor(private readonly input: { sessions: SubappAiSessionManager; governor: SubappAiRunGovernor; runner: SubappAiRunner }) {}

  async run(request: { installationId: string; sessionName: string; profile: SubappAiProfile; prompt: string; grantedCapabilities: readonly SubappCapabilityName[]; signal?: AbortSignal; readWorkspace?: (path: string, signal: AbortSignal) => Promise<string> }): Promise<{ output: string; chargedTokens: number }> {
    request.signal?.throwIfAborted()
    if (request.prompt.length === 0 || request.prompt.length > 32 * 1024) throw new Error("Subapp AI prompt 无效或超过 32 KiB。")
    const lease = this.input.governor.acquire(request.installationId, request.sessionName)
    try {
      const signal = request.signal === undefined ? lease.signal : AbortSignal.any([lease.signal, request.signal])
      signal.throwIfAborted()
      const session = await this.input.sessions.openSession({ installationId: request.installationId, name: request.sessionName, profile: request.profile, grantedCapabilities: request.grantedCapabilities })
      signal.throwIfAborted()
      const allowedTools = scopedCodingTools(request.profile, request.grantedCapabilities)
      const result = await this.input.runner.run({ sessionId: session.sessionId, prompt: request.prompt, profile: request.profile, allowedTools, signal, ...(allowedTools.includes("workspace.read") && request.readWorkspace !== undefined ? { readWorkspace: request.readWorkspace } : {}) })
      signal.throwIfAborted()
      lease.close(result.chargedTokens)
      return { output: result.output, chargedTokens: result.chargedTokens }
    } catch (error) {
      lease.close(0)
      throw error
    }
  }
}
