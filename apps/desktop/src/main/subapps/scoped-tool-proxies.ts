import type { CapabilityBroker, BrokerContext, CommandRule } from "./capability-broker.ts"
import type { ScopedCodingTool } from "./scoped-coding-tools.ts"

export type ScopedCodingToolProxies = {
  readWorkspace?: (path: string) => Promise<string>
  writeWorkspace?: (path: string, content: string) => Promise<void>
  runCommand?: (command: CommandRule) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  fetch?: (url: string, method?: string) => Promise<{ status: number; body: string }>
}

/** Host proxy 的唯一实现：所有实际 I/O 仍回到 CapabilityBroker，不能调用 Node 工具。 */
export const createScopedCodingToolProxies = (input: {
  allowedTools: readonly ScopedCodingTool[]
  broker: CapabilityBroker
  context: BrokerContext
}): ScopedCodingToolProxies => {
  const allowed = new Set(input.allowedTools)
  return {
    ...(allowed.has("workspace.read") ? { readWorkspace: async (path: string) => await input.broker.readWorkspace(input.context, path) } : {}),
    ...(allowed.has("workspace.write") ? { writeWorkspace: async (path: string, content: string) => await input.broker.writeWorkspace(input.context, path, content) } : {}),
    ...(allowed.has("command.run") ? { runCommand: async (command: CommandRule) => await input.broker.runCommand(input.context, command) } : {}),
    ...(allowed.has("network.fetch") ? { fetch: async (url: string, method = "GET") => {
      const response = await input.broker.fetch(input.context, { url, method })
      return { status: response.status, body: await response.text() }
    } } : {}),
  }
}
