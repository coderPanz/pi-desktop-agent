/**
 * 给 UI 展示用：：会话摘要、工具状态、应用信息
 */

import type { ConversationId, EntryId, TaskId } from "./frame.ts"
import type { IpcErrorPayload } from "./errors.ts"

/** 会话列表里的一条记录 */
export type ConversationSummary = {
  readonly id: ConversationId
  /** 从哪个会话的哪条消息分叉出来的；根会话没有。 */
  readonly parent:
    | {
        readonly conversationId: ConversationId
        readonly at: EntryId
      }
    | undefined
  /** 有没有正在跑的回答。 */
  readonly busy: boolean
  /** 排队等着的消息条数。 */
  readonly queued: number
  /** 侧栏标题：第一条用户消息（超过 10 字时是它的 AI 摘要）；还没说过话就是 undefined。 */
  readonly title: string | undefined
  /** 是否置顶：置顶的排在「最近」最前面（`app.pins`）。 */
  readonly pinned: boolean
  /**
   * 最近一次提交用户输入的时间（epoch 毫秒）；「最近」按它倒序，行右侧显示相对时间。
   * 还没说过话、或者是这份文档上线前就存在的旧会话时是 undefined。
   */
  readonly updatedAt: number | undefined
}

/** 工具调用明面上的三种状态：等着跑 / 跑着 / 跑完了。 */
export type ToolStatus = "pending" | "running" | "done"

/** 界面上一个工具调用长什么样。输出太长时只留头尾，丢掉多少单独记着 */
export type ToolInfo = {
  readonly callId: string
  readonly name: string
  readonly status: ToolStatus
  /** 跑完后结果存成的条目；工具出错或被丢掉时没有。 */
  readonly entryId?: EntryId
  readonly taskId?: TaskId
  readonly output?: string
  readonly droppedBytes?: number
  readonly droppedLines?: number
  /** 工具报错了（抛错，或自己返回 isError）。 */
  readonly isError?: boolean
}

/** 审批结果的三种终态：同意、拒绝、超时未决（视为拒绝）。 */
export type ApprovalDecision = "approved" | "denied" | "expired"

/**
 * 一条待审批请求在 IPC 上传输的形状。
 *
 * 与 `@pi/shared-docs` 的 `app.approvals` 保持同形，但那个包带 `pi-durable`，
 * 渲染进程不能 import；所以线上单独声明一份（改名即契约）。
 */
export type ApprovalView = {
  /** 审批请求 id */
  readonly id: string
  readonly conversationId: ConversationId // 会话 id
  /** 工具调用 id（`ToolCall.id`），与 `pi.live.tools[].callId` 对应  */
  readonly callId: string
  readonly tool: string // 工具名称
  /** 审批描述-给人看 */
  readonly summary: string
  readonly createdAt: number // 审批请求创建时间
}

/** 整体运行状况，给启动自检和状态栏用；不含任何消息内容。 */
export type HostStatus = {
  /** 调度器在不在推进。 */
  readonly scheduling: "running" | "paused" | "closing" | "failed"
  /** 仅宿主失效时存在；不是模型请求或单次工具失败。 */
  readonly error?: IpcErrorPayload
  /** 任务总数 / 在跑的 / 卡住的 / 还没结算的提交数。 */
  readonly tasks: number
  readonly running: number
  readonly blocked: number
  readonly submissions: number
}

/** 应用和环境信息。界面自己不猜，全部由主进程给。 */
export type HostInfo = {
  readonly appVersion: string
  /** 不在 Electron 里跑时为 undefined（如 CLI、测试）。 */
  readonly electron: string | undefined
  readonly node: string
  readonly chrome: string | undefined
  readonly platform: string
  /** 数据根目录（绝对路径），界面只用来显示。 */
  readonly dataDir: string
  /** 起始会话 id，由主进程给，界面不自己算。 */
  readonly rootConversationId: ConversationId
  /** 当前配置好的模型；没配就是 undefined。 */
  readonly model: { readonly provider: string; readonly modelId: string } | undefined
}

export type ModelThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

/** 模型配置在界面上的形状；密钥永远不回传，只说有没有。 */
export type ModelSettingsView = {
  readonly modelId: string | undefined
  readonly baseUrl: string | undefined
  readonly models: readonly { readonly id: string; readonly name: string; readonly thinkingLevels: readonly ModelThinkingLevel[] }[]
  /** env = 环境变量固定生效；settings = 应用内配置；none = 尚未配置。 */
  readonly source: "env" | "settings" | "none"
  readonly key: { readonly stored: boolean; readonly env: boolean }
  /** 环境变量优先时界面不允许改配置，避免“改了不生效”。 */
  readonly locked: boolean
}

/** 本轮改动里的一个文件（git 统计；非 git 时只有路径）。 */
export type ChangedFileView = {
  readonly path: string
  readonly added: number
  readonly removed: number
  readonly binary: boolean
}

/** 「本轮改动」卡片的数据。`repo:false` 表示工作区不在 git 仓库，此时 `files` 为空。 */
export type ChangeSummaryView = {
  readonly submissionId: number
  readonly repo: boolean
  readonly files: readonly ChangedFileView[]
  readonly truncated: boolean
}
