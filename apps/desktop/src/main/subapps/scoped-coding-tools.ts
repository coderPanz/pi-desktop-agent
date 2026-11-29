import type { SubappCapabilityName } from "@pi/shared-types"

import type { SubappAiProfile } from "./ai-session-manager.ts"

export type ScopedCodingTool = "workspace.read" | "workspace.write" | "command.run" | "network.fetch"

/**
 * Harness tool snapshot 只由 profile ∩ 最终 grant 计算；不导入宿主默认 coding registry。
 * 返回的是将来注册 Host proxy tool 的白名单，绝不是 package 可直接执行的 Node 工具。
 */
export const scopedCodingTools = (profile: SubappAiProfile, grant: readonly SubappCapabilityName[]): readonly ScopedCodingTool[] => {
  const allowed = new Set(grant)
  const tools: ScopedCodingTool[] = []
  if (profile !== "analysis" && allowed.has("workspace.read")) tools.push("workspace.read")
  if ((profile === "coding-workspace" || profile === "coding-git" || profile === "coding-networked" || profile === "automation") && allowed.has("workspace.write")) tools.push("workspace.write")
  if ((profile === "coding-git" || profile === "coding-networked" || profile === "automation") && allowed.has("command.run")) tools.push("command.run")
  if ((profile === "coding-networked" || profile === "automation") && allowed.has("network.fetch")) tools.push("network.fetch")
  return tools
}
