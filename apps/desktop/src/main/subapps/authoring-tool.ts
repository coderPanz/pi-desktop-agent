import { readFile } from "node:fs/promises"
import path from "node:path"

import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable"
import { Type } from "typebox"
import type { SubappPackageManifest } from "@pi/shared-types"

import type { SubappPlatform } from "./platform.ts"

const schema = Type.Object({
  sourceDirectory: Type.String({ description: "Subapp 源码目录，相对当前 workspace，且必须位于 subapps/ 下。目录须包含 manifest.json、ui/index.html、service/index.js。" }),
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
      const manifestPath = path.join(source, "manifest.json")
      const manifest = await readFile(manifestPath, "utf8").then(value => JSON.parse(value) as SubappPackageManifest).catch(() => undefined)
      if (manifest === undefined) return { isError: true, output: [{ type: "text" as const, text: "无法读取 subapp manifest.json。请确认文件存在且为有效 JSON。" }] }
      try {
        const candidate = await input.platform.buildInstallCandidate({ manifest, source, trustedSenderId: input.trustedSenderId() })
        input.onCandidate(candidate.candidateId)
        return { output: [{ type: "text" as const, text: `已生成 Subapp 安装候选：${candidate.candidateId}\n主窗口已打开安装确认；安装前仍需由用户审核名称、权限和发布者状态。` }], details: { candidateId: candidate.candidateId, packageHash: candidate.packageHash, name: manifest.name } }
      } catch (error) {
        return { isError: true, output: [{ type: "text" as const, text: `Subapp 构建失败：${error instanceof Error ? error.message : String(error)}` }] }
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
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative) || !relative.startsWith(`subapps${path.sep}`)) throw new Error("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
  return source
}
