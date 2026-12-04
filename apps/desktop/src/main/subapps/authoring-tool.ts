import { lstat, realpath } from "node:fs/promises"
import path from "node:path"

import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable"
import { Type } from "typebox"
import type { SubappPlatform } from "./platform.ts"
import { SubappPackageError } from "./package-store.ts"

const schema = Type.Object({
  sourceDirectory: Type.String({ description: "Subapp 源码目录，相对当前 workspace，且必须位于 subapps/ 下。须包含 manifest.json；本地界面需要 ui/index.html，声明工具需要 service/index.ts。" }),
})

const progressSchema = Type.Object({
  sourceDirectory: Type.String({ description: "本次应用的源码目录，例如 subapps/class-scheduler；同一任务的每次上报须保持一致。" }),
  name: Type.String({ minLength: 1, maxLength: 80, description: "面向用户的应用名称。" }),
  phase: Type.Union([Type.Literal("understanding"), Type.Literal("planning"), Type.Literal("building"), Type.Literal("verifying")]),
  status: Type.Union([Type.Literal("started"), Type.Literal("completed"), Type.Literal("failed")]),
  description: Type.String({ minLength: 1, maxLength: 240, description: "简述实际正在做、已做或失败的工作，不要推测结果。" }),
})

/** 主对话唯一可用的 authoring 入口：只能制作安装候选，最终安装仍由用户在主窗口确认。 */
export const createSubappAuthoringExtension = (input: { platform: SubappPlatform; workspaceRoot: string; trustedSenderId: () => number; onCandidate: (candidateId: string) => void }): Extension<ToolRegistration> => defineExtension({
  name: "subapp-authoring",
  sections: [{
    key: "subapp_creation_progress",
    render: () => "当用户要求创建或修改 SubApp 时，先确定 subapps/ 下的源码目录并调用 report_subapp_progress 标记需求理解开始。每个阶段开始、完成或失败时分别上报，phase 依次为 understanding、planning、building、verifying；同一任务始终使用相同的 sourceDirectory 和应用名称。只上报实际进展，需要用户补充信息时如实说明。完成验证后调用 prepare_subapp_install；构建安装候选不代表已经安装。普通对话无需调用该工具。",
  }],
  tools: [defineTool({
    name: "prepare_subapp_install",
    description: "将 workspace/subapps/ 下已写好的 Subapp 源码构建成安装候选。不会安装、不会授予权限；成功后让用户在主窗口确认候选。",
    parameters: schema,
    replay: "unsafe",
    async execute(args) {
      const source = resolveSource(input.workspaceRoot, args.sourceDirectory)
      const sourceBoundary = await assertSourceBoundary(input.workspaceRoot, source).catch(error => {
        if (error instanceof SubappPackageError) throw error
        throw new SubappPackageError("无法读取 Subapp 源码目录，请检查路径和权限。")
      })
      try {
        const candidate = await input.platform.buildInstallCandidate({ source, sourceBoundary, trustedSenderId: input.trustedSenderId() })
        input.onCandidate(candidate.candidateId)
        return { output: [{ type: "text" as const, text: `已生成 Subapp 安装候选：${candidate.candidateId}\n主窗口已打开安装确认；安装前仍需由用户审核名称、权限和发布者状态。` }], details: { candidateId: candidate.candidateId, packageHash: candidate.packageHash, name: candidate.manifest?.name } }
      } catch (error) {
        const message = error instanceof SubappPackageError ? error.message : "无法读取源码或完成构建，请检查源码路径及本机构建环境。"
        return { isError: true, output: [{ type: "text" as const, text: `Subapp 构建失败：${message}` }] }
      }
    },
  }), defineTool({
    name: "report_subapp_progress",
    description: "记录 SubApp 创建任务的实际阶段变化，供对应会话中的进度卡片展示。",
    parameters: progressSchema,
    replay: "safe",
    executionMode: "sequential",
    async execute(args) {
      const source = resolveSource(input.workspaceRoot, args.sourceDirectory)
      return {
        output: [{ type: "text" as const, text: "已记录 SubApp 创建进度。" }],
        details: { ...args, sourceDirectory: path.relative(input.workspaceRoot, source).split(path.sep).join("/") },
      }
    },
  })],
})

const resolveSource = (workspaceRoot: string, requested: string): string => {
  const root = path.resolve(workspaceRoot)
  const source = path.resolve(root, requested)
  const relative = path.relative(root, source)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative) || !relative.startsWith(`subapps${path.sep}`)) throw new SubappPackageError("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
  return source
}

const assertSourceBoundary = async (workspaceRoot: string, source: string): Promise<string> => {
  const root = path.resolve(workspaceRoot)
  const workspace = await realpath(root)
  const parts = path.relative(root, source).split(path.sep)
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    const entry = await lstat(current)
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new SubappPackageError("Subapp 源码路径只能包含普通目录，不能使用符号链接。")
  }
  const allowed = path.join(workspace, "subapps")
  const actual = await realpath(source)
  if (!actual.startsWith(`${allowed}${path.sep}`)) throw new SubappPackageError("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
  return allowed
}
