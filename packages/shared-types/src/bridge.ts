/**
 * preload 通过 `contextBridge` 暴露给渲染进程的那层 API
 *
 * 类型放在契约包里，三处共用一个定义：
 *   - preload 按它实现；
 *   - 渲染进程按它调用（`window.pi`）；
 *   - 主进程按 `IpcMap` / `PushMap` 应答。
 *
 * 刻意只给两个通用方法，而不是每个通道一个具名函数：
 * 具名包装放在渲染进程的 `ipc.ts` 里（那边可以自由分层），preload 越薄越安全。
 * **不暴露 `ipcRenderer`**：一旦暴露，渲染进程就能向任意通道发消息。
 */
import type { IpcChannel, IpcRequest, IpcResult } from "./ipc.ts"
import type { PushChannel, PushMap } from "./push.ts"
import type { SubappCapabilityName, SubappDiagnosticEvent, SubappDiagnosticKind, SubappInstallConfirmation, SubappInstallReview, SubappInstallation, SubappJobSummary, SubappUpgradeConfirmation } from "./subapps.ts"

/**
 * 一条命令：成功带值，失败带码。
 *
 * **不在 preload 里把失败转成 throw**：那样错误码就只剩 message 字符串，
 * 界面没法按 `BUSY` / `SESSION_FAILED` 分别处理。压成异常这一步放在渲染进程的 `ipc.ts`，
 * 那里可以带着 code 一起抛。
 */
export type BridgeInvoke = <K extends IpcChannel>(
  channel: K,
  request: IpcRequest<K>,
) => Promise<IpcResult<K>>

/** 订阅一条推送；返回值是取消订阅。 */
export type BridgeSubscribe = <K extends PushChannel>(
  channel: K,
  listener: (payload: PushMap[K]) => void,
) => () => void

/** 主进程与渲染进程之间的全部通道名：preload 用它做白名单。 */
export const IPC_INVOKE_CHANNEL = "pi:invoke"
export const PUSH_CHANNELS: readonly PushChannel[] = ["view", "host.status", "approval", "submission", "conv.title"]

export type SubappHostBridge = {
  /** 安装确认使用固定 IPC；不暴露通用的 Subapp IPC channel。 */
  readonly getInstallReview: (candidateId: string) => Promise<SubappInstallReview>
  readonly confirmInstall: (request: SubappInstallConfirmation) => Promise<SubappInstallation>
  readonly confirmUpgrade: (request: SubappUpgradeConfirmation) => Promise<SubappInstallation>
  readonly canRotateLocalSigning: () => Promise<boolean>
  readonly rotateLocalSigning: () => Promise<boolean>
  readonly listInstallations: () => Promise<readonly SubappInstallation[]>
  readonly renameInstallation: (installationId: string, name: string) => Promise<SubappInstallation>
  readonly setAiModel: (installationId: string, modelId: string | null) => Promise<SubappInstallation>
  readonly openUi: (installationId: string) => Promise<void>
  readonly closeUi: (installationId: string) => Promise<void>
  readonly closeActiveUi: () => Promise<void>
  readonly reloadUi: (installationId: string) => Promise<void>
  /** Host 侧栏布局变化后，同步可见 Subapp UI 的工作区边界。 */
  readonly setWorkspaceSidebarCollapsed: (collapsed: boolean) => Promise<void>
  readonly disableInstallation: (installationId: string) => Promise<void>
  readonly enableInstallation: (installationId: string) => Promise<boolean>
  readonly uninstallInstallation: (installationId: string) => Promise<boolean>
  readonly revokeCapabilities: (installationId: string, capabilities: readonly SubappCapabilityName[]) => Promise<SubappInstallation>
  readonly listDiagnostics: (kind: SubappDiagnosticKind, installationId?: string) => Promise<readonly SubappDiagnosticEvent[]>
  readonly listJobs: (installationId?: string) => Promise<readonly SubappJobSummary[]>
  readonly cancelJob: (jobId: string) => Promise<void>
  readonly clearCompletedJobs: (installationId: string) => Promise<number>
  /** 仅 Host authoring tool 推送安装候选；主窗口无法自行伪造 trusted candidate。 */
  readonly onInstallCandidate: (listener: (candidateId: string) => void) => () => void
  readonly onUiClosed: (listener: (installationId: string) => void) => () => void
}

export type BrowserState = {
  readonly url: string
  readonly title: string
  readonly loading: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly error?: string
}

export type BrowserHostBridge = {
  readonly open: (url?: string) => Promise<BrowserState>
  readonly navigate: (url: string) => Promise<void>
  readonly back: () => Promise<void>
  readonly forward: () => Promise<void>
  readonly reload: () => Promise<void>
  readonly setBounds: (bounds: { x: number; y: number; width: number; height: number } | null) => Promise<void>
  readonly close: () => Promise<void>
  readonly onState: (listener: (state: BrowserState) => void) => () => void
}

export type PiBridge = {
  readonly invoke: BridgeInvoke
  readonly subscribe: BridgeSubscribe
  readonly subapps: SubappHostBridge
  readonly browser: BrowserHostBridge
}
