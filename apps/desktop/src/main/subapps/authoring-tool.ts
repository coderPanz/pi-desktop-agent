import { lstat, realpath } from "node:fs/promises"
import path from "node:path"

import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable"
import { Type } from "typebox"
import type { SubappPlatform } from "./platform.ts"
import { SubappPackageError } from "./package-store.ts"

const schema = Type.Object({
  sourceDirectory: Type.String({ description: "Subapp 源码目录，相对当前 workspace，且必须位于 subapps/ 下。须包含 manifest.json；本地界面需要 ui/index.html，声明工具、Service 方法或后台任务需要 service/index.ts。" }),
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
  }, {
    key: "subapp_creation_runtime",
    render: () => [
      "SubApp 使用隔离的本地 Web UI 和按需 Service，不要假设可以启动 Node、Python、HTTP 服务器或访问 Node/Electron API。新应用优先使用 formatVersion: 2、apiVersion: 1，manifest 固定入口为 ui/index.html 和 service/index.js；源码中的 Service 入口是 service/index.ts。构建器只复制静态 UI，不编译 UI 源码，不联网安装依赖；Service 的依赖必须在源码目录内。",
      "需要业务逻辑或持久化写入时，在 manifest 的 service.methods 声明方法名、inputSchema、outputSchema、allowedCallers: [\"ui\"] 和 requiredCapabilities，在 capabilities 中声明对应能力及用途；UI 使用 window.piSubapp.service.call(name, input)，Service 使用 window.piSubapp.service.handle(name, handler) 注册。输入输出必须符合声明的 JSON Schema，且只能使用 Host 支持的子集：object、array、string、number、integer、boolean、null 及其基本约束，不支持 $ref、oneOf、正则等。每次调用使用独立执行环境，跨调用状态保存在托管存储中。",
      "例如需要保存结构化记录时，声明 storage.records，由 Service 使用 window.piSubapp.storage.records.put(collection, key, value) 写入、list/get/query 读取；v2 界面不能直接写入。应用可选择 formatVersion: 3，并用 recordModels 声明 JSON Schema、keyField、标量 indexes 和引用字段 references；模型变更需提高 storageSchemaVersion 并声明连续的 storageMigrations，支持 renameField、removeField、setDefault 记录字段操作及 renameKvKey、removeKvKey、setKvDefault KV 操作；scope 可选 installation、workspace、conversation，省略为 installation，非 installation 仅迁移已有 scope；当前 SDK 仍只访问 installation 存储。可用 renameBlobJsonField、removeBlobJsonField、setBlobJsonDefault 迁移由记录顶层字段引用的同 scope 小型 JSON Blob，或用 spliceBlobBytes 在校验原字节后替换二进制片段；均需要 storage.records 和 storage.blobs，不支持任意转换脚本。迁移须声明并获得相应存储权限。只有确有后台任务需求才声明 jobs.manage，由 Service 注册 jobs.handle，UI 提交和查询任务；可选 jobs.idempotency 提供提交去重，jobs.scheduleRecurring 提供周期任务，每次执行使用 job.occurrenceId 做业务幂等。v3 可声明 jobEvents，由本地 UI 使用 jobs.emitEvent 发布；需要记录写入与事件原子登记时，获 storage.records 和 jobs.manage 授权的 Service 可检测并调用 storage.records.transactionAndEmit(actions, { name, eventId, data }, conditions)。需要同时操作 KV 和 records 时，Service 可检测并调用 storage.transaction，需同时获得 storage.kv 和 storage.records；若需根据读取结果决定写入，可检测并调用 storage.runTransaction 回调，使用 storage.transaction.callback 能力检测并处理版本冲突，回调内勿执行外部副作用；支持 storage.transaction.callback.query 时可用 tx.records.query 分页查询暂存写入；若需登记事件，可检测并调用 storage.transactionAndEmit；若事件取决于回调读取，可检测 storage.transaction.callback.emit 并用 runTransactionAndEmit 返回声明式事件；均还需 jobs.manage；UI 调用的 Service 方法须声明这些能力。事件和任务受配额约束，事件声明升级须兼容待投递事件。宿主关闭时不执行，恢复可能重复。按需声明最小权限，使用 supports 检测可选 SDK 能力，并在报告验证结果时区分静态检查与实际运行。",
    ].join("\n"),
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
