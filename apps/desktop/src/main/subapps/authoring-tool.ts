import { readFile } from "node:fs/promises"
import path from "node:path"

import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable"
import { Type } from "typebox"
import type { SubappPackageManifest } from "@pi/shared-types"

import type { SubappPlatform } from "./platform.ts"

const schema = Type.Object({
  sourceDirectory: Type.String({ description: "Subapp 源码目录，相对当前 workspace，且必须位于 subapps/ 下。目录须包含 manifest.json、ui/index.html、service/index.js。" }),
})

/** 主对话唯一可用的 authoring 入口：只能制作安装候选，最终安装仍由用户在主窗口确认。 */
export const createSubappAuthoringExtension = (input: { platform: SubappPlatform; workspaceRoot: string; trustedSenderId: () => number; onCandidate: (candidateId: string) => void }): Extension<ToolRegistration> => defineExtension({
  name: "subapp-authoring",
  tools: [defineTool({
    name: "prepare_subapp_install",
    description: "将 workspace/subapps/ 下已写好的 Subapp 源码构建成安装候选。不会安装、不会授予权限；成功后让用户在主窗口确认候选。",
    parameters: schema,
    replay: "unsafe",
    async execute(args) {
      const source = resolveSource(input.workspaceRoot, args.sourceDirectory)
      const manifestPath = path.join(source, "manifest.json")
      const manifest = await readFile(manifestPath, "utf8").then(value => JSON.parse(value) as SubappPackageManifest).catch(() => undefined)
      if (manifest === undefined) return { output: [{ type: "text" as const, text: "无法读取 subapp manifest.json。请确认文件存在且为有效 JSON。" }] }
      try {
        const candidate = await input.platform.buildInstallCandidate({ manifest, source, trustedSenderId: input.trustedSenderId() })
        input.onCandidate(candidate.candidateId)
        return { output: [{ type: "text" as const, text: `已生成 Subapp 安装候选：${candidate.candidateId}\n主窗口已打开安装确认；安装前仍需由用户审核名称、权限和发布者状态。` }], details: { candidateId: candidate.candidateId, packageHash: candidate.packageHash } }
      } catch (error) {
        return { output: [{ type: "text" as const, text: `Subapp 构建失败：${error instanceof Error ? error.message : String(error)}` }] }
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
