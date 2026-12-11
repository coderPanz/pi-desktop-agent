import type { SubappCapabilityName, ViewSnapshot } from "@pi/shared-types"
import type { ModelRef } from "@earendil-works/pi-durable"

import type { SubappAiProfile, SubappAiSessionManager } from "./ai-session-manager.ts"
import type { SubappAiRunGovernor } from "./ai-run-governor.ts"
import { scopedCodingTools, type ScopedCodingTool } from "./scoped-coding-tools.ts"
import { createScopedAiToolProxies, type ScopedAiToolProxies } from "./scoped-tool-proxies.ts"

export interface SubappAiRunner {
  run(input: { sessionId: string; prompt: string; profile: SubappAiProfile; model?: ModelRef; allowedTools: readonly ScopedCodingTool[]; signal: AbortSignal; onProgress?: (snapshot: ViewSnapshot) => void } & ScopedAiToolProxies): Promise<{ output: string; textOutput?: string; chargedTokens: number }>
}

/** 独立 Harness Runner：模型配置可复用，但 Conversation / Registry / Storage 绝不复用主 Agent。 */
export const createIsolatedHarnessRunner = (sessions: SubappAiSessionManager, model: ModelRef | (() => ModelRef | undefined)): SubappAiRunner => ({
  async run(input) {
    const [installationId, sessionName] = input.sessionId.replace(/^subapp:/, "").split(":")
    if (installationId === undefined || sessionName === undefined) throw new Error("Subapp AI sessionId 无效。")
    const selected = input.model ?? (typeof model === "function" ? model() : model)
    if (selected === undefined) throw new Error("宿主未配置可用的 AI 模型。")
    return await sessions.runPrompt({ installationId, name: sessionName, model: selected, prompt: input.prompt, signal: input.signal, onProgress: input.onProgress, ...createScopedAiToolProxies(input.allowedTools, input) })
  },
})

/** Service Runtime 的 Host AI 入口；runner 不可用时调用方必须拒绝，不能借用主 Agent。 */
export class SubappAiService {
  constructor(private readonly input: { sessions: SubappAiSessionManager; governor: SubappAiRunGovernor; runner: SubappAiRunner }) {}

  async run(request: { installationId: string; sessionName: string; profile: SubappAiProfile; model?: ModelRef; prompt: string; grantedCapabilities: readonly SubappCapabilityName[]; signal?: AbortSignal; onProgress?: (snapshot: ViewSnapshot) => void } & ScopedAiToolProxies): Promise<{ output: string; textOutput?: string; chargedTokens: number }> {
    request.signal?.throwIfAborted()
    if (request.prompt.length === 0 || request.prompt.length > 32 * 1024) throw new Error("Subapp AI prompt 无效或超过 32 KiB。")
    const lease = this.input.governor.acquire(request.installationId, request.sessionName)
    try {
      const signal = request.signal === undefined ? lease.signal : AbortSignal.any([lease.signal, request.signal])
      signal.throwIfAborted()
      const session = await this.input.sessions.openSession({ installationId: request.installationId, name: request.sessionName, profile: request.profile, grantedCapabilities: request.grantedCapabilities })
      signal.throwIfAborted()
      const allowedTools = scopedCodingTools(request.profile, request.grantedCapabilities)
      const result = await this.input.runner.run({ sessionId: session.sessionId, prompt: request.prompt, profile: request.profile, ...(request.model === undefined ? {} : { model: request.model }), allowedTools, signal, onProgress: request.onProgress, ...createScopedAiToolProxies(allowedTools, request) })
      signal.throwIfAborted()
      lease.close(result.chargedTokens)
      return { output: result.output, ...(result.textOutput === undefined ? {} : { textOutput: result.textOutput }), chargedTokens: result.chargedTokens }
    } catch (error) {
      lease.close(0)
      throw error
    }
  }
}
