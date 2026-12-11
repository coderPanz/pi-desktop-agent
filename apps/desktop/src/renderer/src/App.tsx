import { useCallback, useEffect, useState } from "react"

import { failedInput, hostUnavailable, submissionFailure } from "@pi/shared-types"
import type { ChatImage, SubappInstallation } from "@pi/shared-types"

import { ApprovalBar } from "./components/ApprovalBar.tsx"
import { BrowserPanel } from "./components/BrowserPanel.tsx"
import { AssistantAvatar } from "./components/AssistantAvatar.tsx"
import { Composer } from "./components/Composer.tsx"
import { ConversationTree } from "./components/ConversationTree.tsx"
import { Icon } from "./components/Icon.tsx"
import { MessageList } from "./components/MessageList.tsx"
import { HostFailureBanner } from "./components/HostFailureBanner.tsx"
import { ModelSettingsDialog } from "./components/ModelSettingsDialog.tsx"
import { SubappInstallDialog } from "./components/SubappInstallDialog.tsx"
import { SubappSidebarMenu } from "./components/SubappSidebarMenu.tsx"
import { SubappWorkshop } from "./components/SubappWorkshop.tsx"
import {
  compactionFailure,
  conversationModel,
  conversationThinking,
  generationFailure,
  isRunning,
  queuedItems,
  toolSlots,
  touchedPaths,
} from "./docs.ts"
import { invoke, IpcCallError } from "./ipc.ts"
import { useConversation } from "./hooks/useConversation.ts"
import { useConversationNavigation } from "./hooks/useConversationNavigation.ts"
import { useModelSettings } from "./hooks/useModelSettings.ts"
import { useApprovals, useHost } from "./hooks/useHost.ts"
import { useChanges } from "./hooks/useChanges.ts"
import { useCountdownAt } from "./hooks/useCountdown.ts"
import { useNow } from "./hooks/useNow.ts"
import { useSubmission } from "./hooks/useSubmission.ts"
import { useSubapps } from "./hooks/useSubapps.ts"
import { useBrowser } from "./hooks/useBrowser.ts"
import { ChatDrafts } from "./lib/chatDrafts.ts"

export function App() {
  // 获取应用信息和状态，host.status 左侧会话列表的汇总信息
  const host = useHost()
  const unavailable = hostUnavailable(host.status)
  // 模型配置（密钥不回显）；保存后只影响新建会话
  const modelSettings = useModelSettings(host.loaded)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // 侧栏收起后保留窄栏，展开按钮始终可发现；偏好在本机持久化。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("pi.sidebar.collapsed") === "true")
  const [error, setError] = useState<string | undefined>(undefined)
  const subapps = useSubapps(host.loaded, setError)
  const browser = useBrowser(setError)
  const openWorkshop = (): void => { browser.close(); subapps.openWorkshop() }
  const openSubapp = (installation: SubappInstallation): void => { browser.close(); subapps.openApp(installation) }
  useEffect(() => {
    localStorage.setItem("pi.sidebar.collapsed", String(sidebarCollapsed))
    void window.pi?.subapps.setWorkspaceSidebarCollapsed(sidebarCollapsed).catch(() => {})
  }, [sidebarCollapsed])
  // 文件在卡片内被编辑后，用它触发「本轮改动」刷新
  const [changesRevision, setChangesRevision] = useState(0)
  const [busyAction, setBusyAction] = useState<string | undefined>(undefined)
  const [drafts] = useState(() => new ChatDrafts())
  // 会话动作共用错误出口；存储失效时同步读取宿主健康状态。
  const run = useCallback(
    async (label: string, action: () => Promise<void>) => {
      if (unavailable && label !== "重启") return false
      setBusyAction(label)
      setError(undefined)
      try {
        await action()
        return true
      } catch (cause) {
        if (cause instanceof IpcCallError && cause.code === "SESSION_FAILED") {
          await host.checkHealth().catch(() => {})
        }
        setError(cause instanceof Error ? cause.message : String(cause))
        return false
      } finally {
        setBusyAction(undefined)
      }
    },
    [unavailable, host.checkHealth],
  )

  const { selected, collapsed, draftOpen, recent, create, select, remove, rename, pin, toggle } = useConversationNavigation(host, run, subapps.returnToConversation, drafts)
  // 对话内容、流式生成的状态
  const conversation = useConversation(selected, !unavailable)
  // 当前会话还有哪些工具调用在等你批准」
  const approvals = useApprovals(selected, !unavailable)
  // 用于追踪：用户发出去的指令 的生命周期
  const submission = useSubmission(selected, !unavailable)
  // 本轮改动：统计随条目数刷新（一轮结束条目会变），diff 点开才拉
  const changes = useChanges(selected, (conversation.snapshot?.entries.length ?? 0) + changesRevision)

  /**
   * 会话列表跟着条目走：用户消息落盘后，侧栏标题（第一条用户消息 / 它的摘要）才有内容。
   * 只依赖条数，一次对话里最多刷几次；主进程侧第一条用户消息有缓存，不会重复翻条目。
   */
  useEffect(() => {
    if (conversation.snapshot === undefined) return
    void host.refresh().catch(() => {})
  }, [conversation.snapshot?.entries.length, host.info, host.refresh])

  // 会话只读副本
  const snapshot = conversation.snapshot
  const currentModel = snapshot === undefined ? undefined : conversationModel(snapshot)
  const thinkingLevel = snapshot === undefined ? "off" : conversationThinking(snapshot)
  // 会话是否正忙
  const running = !unavailable && snapshot !== undefined && isRunning(snapshot)
  // 正在自动重试的生成失败（来自快照的 pi.live.generation.retry）
  const retryFailure =
    snapshot === undefined ? undefined : generationFailure(snapshot)
  // 本轮提交的终态失败（来自提交追踪，需结合快照校验是否仍属当前上下文）
  const terminalFailure = submissionFailure(submission, snapshot)
  // 重试要复用那次失败的输入原文；拿不到就不给按钮，不猜内容
  const retryInput = failedInput(submission, snapshot)
  const retryInSeconds = useCountdownAt(retryFailure?.retryAt)
  // 最近一次压缩失败（来自快照的 pi.live.compactionFailure）
  const compactionError =
    snapshot === undefined ? undefined : compactionFailure(snapshot)
  // 排队等待进上下文的输入（来自快照的 pi.inbox）
  const queued = snapshot === undefined ? [] : queuedItems(snapshot)
  // 本轮工具调用状态的数据提取
  const tools = snapshot === undefined ? [] : toolSlots(snapshot)
  // 相对时间自己走：侧栏的「刚刚 / 5分钟前」要跟着时间变
  const now = useNow()
  // 「新建会话」只在动作在飞时置灰；当前会话还是空草稿时按钮照旧可点，只是点了不再新建（见 create）
  const createDisabled = unavailable || busyAction !== undefined
  const conversationVisible = !subapps.workshopOpen && subapps.activeId === undefined

  const send = async (text: string, images: readonly ChatImage[]): Promise<boolean> => {
    if (selected === undefined) return false
    return await run("发送", async () => {
      await invoke("conv.submit", { conversationId: selected, text, images })
      // 提交成功后刷新失败不能让用户误以为消息没发出，造成重复提交。
      await host.refresh().catch(() => {})
    })
  }

  const abort = (): void => {
    if (selected === undefined) return
    void run("停止", async () => {
      await invoke("conv.abort", { conversationId: selected })
    })
  }

  /** 重试：用新的 requestId 重新提交同一段输入（复用旧 id 会命中幂等键，等于没重发）。 */
  const retry = (): void => {
    if (selected === undefined || retryInput === undefined) return
    void run("重试", async () => {
      await invoke("conv.submit", {
        conversationId: selected,
        text: retryInput.text,
        images: retryInput.images,
        requestId: crypto.randomUUID(),
      })
      await host.refresh()
    })
  }

  return (
    <main
      data-platform={host.info?.platform}
      className="pi-app flex h-dvh min-h-0 flex-col overflow-hidden font-sans text-[13px] text-primary"
    >
      {settingsOpen ? (
        <ModelSettingsDialog
          view={modelSettings.view}
          disabled={unavailable}
          onClose={() => setSettingsOpen(false)}
          onSave={modelSettings.save}
          onClearKey={modelSettings.clearKey}
        />
      ) : null}

      {subapps.installCandidateId === null ? null : <SubappInstallDialog key={subapps.installCandidateId} candidateId={subapps.installCandidateId} onInstalled={subapps.refresh} onClose={() => subapps.closeInstallDialog(subapps.installCandidateId!)} />}

      <HostFailureBanner status={host.status} restarting={busyAction === "重启"} onRestart={() => {
        void run("重启", host.restart)
      }} />
      {error === undefined ? null : (
        <Banner tone="error" onDismiss={() => setError(undefined)}>
          {error}
        </Banner>
      )}
      {retryFailure === undefined && terminalFailure === undefined ? null : (
        <Banner
          tone="warn"
          action={
            retryFailure === undefined && retryInput !== undefined ? (
              <button
                className="shrink-0 rounded-lg border border-warning/25 px-2.5 py-1 font-medium hover:bg-warning/10 disabled:opacity-50"
                disabled={unavailable || busyAction !== undefined}
                onClick={retry}
                data-tooltip="用同样的输入重新提交"
              >
                {busyAction === "重试" ? "重试中…" : "重试"}
              </button>
            ) : retryInSeconds === undefined ? null : (
              <span className="shrink-0 tabular-nums text-warning/80">
                {retryInSeconds === 0 ? "即将重试…" : `${retryInSeconds} 秒后重试`}
              </span>
            )
          }
        >
          生成失败：{retryFailure?.message ?? terminalFailure}
        </Banner>
      )}
      {compactionError === undefined ? null : (
        <Banner tone="warn">压缩失败：{compactionError}</Banner>
      )}

      <fieldset disabled={unavailable} className="contents" aria-label="会话与工具操作">
      <div className={`pi-shell grid min-h-0 flex-1 ${sidebarCollapsed ? "grid-cols-[64px_minmax(0,1fr)]" : "grid-cols-[264px_minmax(0,1fr)]"}`}>
        <aside
          aria-label="会话侧栏"
          className={sidebarCollapsed
            ? "flex min-h-0 flex-col items-center border-r border-divider bg-sidebar pb-3"
            : "flex min-h-0 flex-col border-r border-divider bg-sidebar px-3 pb-3"}
        >
          {sidebarCollapsed ? (
            <>
              <div className="pi-sidebar-topbar pi-sidebar-topbar--collapsed flex shrink-0 items-center justify-center">
                <SidebarCollapseButton collapsed onClick={() => setSidebarCollapsed(false)} />
              </div>
              <button
                className="mt-2 flex size-9 items-center justify-center rounded-lg text-primary hover:bg-hover active:bg-selection"
                aria-label="新建会话"
                data-tooltip="新建会话"
                disabled={createDisabled}
                onClick={create}
              >
                <Icon name="plus" className="size-4" />
              </button>
              <button
                className={`mt-1 flex size-9 items-center justify-center rounded-lg ${conversationVisible ? "bg-selection text-primary" : "text-secondary hover:bg-hover hover:text-primary"}`}
                aria-label="返回当前会话"
                aria-current={conversationVisible ? "page" : undefined}
                data-tooltip="返回当前会话"
                disabled={selected === undefined}
                onClick={() => { if (selected !== undefined) select(selected) }}
              >
                <Icon name="message" className="size-4" />
              </button>
              <button
                className={`mt-1 flex size-9 items-center justify-center rounded-lg ${subapps.workshopOpen ? "bg-selection text-primary" : "text-secondary hover:bg-hover hover:text-primary"}`}
                aria-label="应用工坊"
                data-tooltip="应用工坊"
                onClick={openWorkshop}
              >
                <Icon name="subapp" className="size-4" />
              </button>
              <div className="mt-2 flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto py-1">
                {subapps.installations?.map(installation => (
                  <button
                    key={installation.installationId}
                    className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${subapps.activeId === installation.installationId ? "bg-selection text-accent" : "text-tertiary hover:bg-hover hover:text-primary"}`}
                    aria-label={installation.displayName ?? installation.packageId}
                    data-tooltip={installation.displayName ?? installation.packageId}
                    onClick={() => openSubapp(installation)}
                  >
                    <span className="text-[11px] font-semibold">{(installation.displayName ?? installation.packageId).slice(0, 1).toUpperCase()}</span>
                  </button>
                ))}
              </div>
              <button
                className="mt-2 flex size-9 shrink-0 items-center justify-center rounded-xl text-secondary hover:bg-hover hover:text-accent"
                aria-label="设置"
                data-tooltip="设置"
                onClick={() => setSettingsOpen(true)}
              >
                <Icon name="gear" className="size-4" />
              </button>
            </>
          ) : (
            <>
              {/* 保留原生窗口拖动区与侧栏切换。 */}
              <div className="pi-sidebar-topbar flex shrink-0 items-center justify-end">
                <SidebarCollapseButton collapsed={false} onClick={() => setSidebarCollapsed(true)} />
              </div>
              <div className="pi-titlebar mb-3 flex h-10 shrink-0 items-center gap-2.5 px-2">
                <AssistantAvatar className="size-8" />
                <div className="min-w-0">
                  <h1 className="truncate text-[14px] font-semibold tracking-tight">WorkPi</h1>
                  <p className="text-[10px] text-tertiary">你的 AI 工作空间</p>
                </div>
              </div>
          {/* 侧栏第一行：新建会话。当前会话还没开始（没有标题）时它就是那个草稿，再点无效，但按钮保持正常样式。 */}
          <button
            className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium active:bg-selection ${draftOpen && conversationVisible ? "bg-selection text-primary" : "text-primary hover:bg-hover"}`}
            disabled={createDisabled}
            aria-current={draftOpen && conversationVisible ? "page" : undefined}
            onClick={create}
            data-tooltip={
              draftOpen
                ? "当前会话还没开始：先发一条消息，再新建"
                : "新建一个空会话"
            }
          >
            <Icon name="plus" className="size-4" />
            新建会话
          </button>
          <div className="mt-1 shrink-0">
            <div className="flex items-center">
            <button
              className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium ${subapps.workshopOpen ? "bg-selection text-primary" : "text-secondary hover:bg-hover hover:text-primary"}`}
              aria-current={subapps.workshopOpen ? "page" : undefined}
              onClick={openWorkshop}
              data-tooltip="打开应用工坊"
            >
              <Icon name="subapp" className="size-4" />
              <span className="min-w-0 flex-1">应用工坊</span>
              {subapps.installations === undefined || subapps.installations.length === 0 ? null : (
                <span className="text-[11px] tabular-nums text-tertiary">{subapps.installations.length}</span>
              )}
            </button>
            <button
                type="button"
                aria-label={subapps.expanded ? "收起子应用" : "展开子应用"}
                aria-expanded={subapps.expanded}
                className="mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-primary"
                onClick={() => subapps.setExpanded(value => !value)}
              >
                <Icon name="chevron" className={`size-3 transition-transform ${subapps.expanded ? "rotate-90" : ""}`} />
              </button>
            </div>
            {subapps.expanded ? <div className="max-h-[min(24vh,168px)] overflow-y-auto"><SubappSidebarMenu
              installations={subapps.installations}
              activeId={subapps.activeId}
              workshopActive={subapps.workshopOpen}
              onOpenWorkshop={openWorkshop}
              onOpenApp={openSubapp}
              onCloseApp={subapps.closeApp}
              onReloadApp={subapps.reloadApp}
              onRenameApp={subapps.renameApp}
              models={modelSettings.view?.models ?? []}
              defaultModelId={modelSettings.view?.modelId}
              onSetAiModel={subapps.setAiModel}
              onUninstallApp={subapps.uninstallApp}
              uninstallingId={subapps.uninstallingId}
            /></div> : null}
          </div>

          <div className="mt-5 flex shrink-0 items-center justify-between px-3">
            <h2 className="text-[11px] font-medium text-tertiary">最近会话</h2>
          </div>

          <div
            className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto"
            aria-label="最近会话"
          >
            {recent.length === 0 ? (
              <p className="px-2 py-1.5 text-[12px] leading-5 text-tertiary">
                还没有会话：发一条消息就会出现在这里。
              </p>
            ) : (
              <ConversationTree
                items={recent}
                selected={conversationVisible ? selected : undefined}
                collapsed={collapsed}
                actions={{ select, delete: remove, rename, pin, toggle }}
                now={now}
              />
            )}
          </div>

          <button
            className="mt-2 flex w-full shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium text-secondary hover:bg-hover hover:text-primary"
            onClick={() => setSettingsOpen(true)}
            data-tooltip="模型与密钥设置"
          >
            <Icon name="gear" className="size-3.5 text-tertiary" />
            设置
          </button>
            </>
          )}
        </aside>

        <div className="flex min-h-0 min-w-0">
        <section
          aria-label="Agent 工作区"
          className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
          onClickCapture={event => {
            const target = event.target
            if (!(target instanceof Element)) return
            const href = target.closest("a")?.getAttribute("href")
            if (href !== undefined && href !== null && /^https?:\/\//i.test(href)) { event.preventDefault(); browser.show(href) }
          }}
        >
          {subapps.workshopOpen ? (
            <SubappWorkshop
              installations={subapps.installations}
              jobs={subapps.jobs}
              clearingJobsId={subapps.clearingJobsId}
              jobNotice={subapps.jobNotice}
              diagnostics={subapps.diagnostics}
              canRotateSigning={subapps.canRotateSigning}
              rotatingSigning={subapps.rotatingSigning}
              signingNotice={subapps.signingNotice}
              onReturnToConversation={subapps.returnToConversation}
              onStartConversation={subapps.returnToConversation}
              onRefresh={subapps.refresh}
              onLoadJobs={subapps.loadJobs}
              onLoadDiagnostics={subapps.loadDiagnostics}
              onOpenInstallation={openSubapp}
              onToggleInstallation={subapps.toggleApp}
              onRevokeCapability={subapps.revokeCapability}
              onCancelJob={subapps.cancelJob}
              onClearCompletedJobs={subapps.clearCompletedJobs}
              onRotateSigning={subapps.rotateSigning}
            />
          ) : <>
          <div className="pi-titlebar flex h-14 shrink-0 items-center gap-2 border-b border-divider px-6">
            <Icon name="message" className="size-4 text-tertiary" />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-secondary">{host.conversations.find(item => item.id === selected)?.title ?? "新会话"}</span>
            <button aria-label="打开浏览器" data-tooltip="打开浏览器" onClick={() => browser.show()} className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] ${browser.open ? "border-accent/20 bg-selection text-accent" : "border-transparent text-secondary hover:bg-hover hover:text-primary"}`}>
              <Icon name="globe" className="size-3.5" />浏览器
            </button>
          </div>
          <ApprovalBar
            pending={approvals.pending}
            onRespond={(id, approved) => {
              void run("审批", async () => {
                await approvals.respond(id, approved)
              })
            }}
          />
          <MessageList
            snapshot={snapshot}
            running={running}
            tools={tools}
            queued={queued}
            installations={subapps.installations}
            installCandidateId={subapps.installCandidateId}
            onOpenFile={(path) => {
              void run("打开文件", async () => { await invoke("file.open", { path }) })
            }}
            changes={changes}
            touchedPaths={touchedPaths(snapshot)}
            onEdited={() => setChangesRevision(value => value + 1)}
            onRevert={async (path) => {
              if (selected === undefined) return false
              try {
                await invoke("file.revert", { conversationId: selected, path, round: changes.round })
                return true
              } catch {
                return false
              }
            }}
            onCopyPath={(path) => {
              void run("复制路径", async () => { await invoke("clipboard.copy", { text: path }) })
            }}
          />
          <Composer
            key={selected}
            conversationId={selected}
            drafts={drafts}
            disabled={unavailable || selected === undefined}
            running={running}
            modelOptions={modelSettings.view?.models ?? []}
            modelId={currentModel}
            thinkingLevel={thinkingLevel}
            modelDisabled={unavailable || selected === undefined || snapshot?.conversation.id !== selected || running || queued.length > 0 || busyAction !== undefined}
            onModelChange={async modelId => selected === undefined ? false : await run("切换模型", async () => { await invoke("conv.setModel", { conversationId: selected, modelId }) })}
            onThinkingChange={async level => selected === undefined ? false : await run("切换思考强度", async () => { await invoke("conv.setThinking", { conversationId: selected, thinkingLevel: level }) })}
            onSend={send}
            onAbort={abort}
          />
          </>}
        </section>
        {browser.open && !subapps.workshopOpen && subapps.activeId === undefined ? <BrowserPanel
          state={browser.state}
          suspended={settingsOpen || subapps.installCandidateId !== null}
          onNavigate={browser.navigate}
          onAction={browser.action}
          onClose={browser.close}
          onBounds={browser.setBounds}
        /> : null}
        </div>
      </div>
      </fieldset>
    </main>
  )
}
function SidebarCollapseButton(props: { readonly collapsed: boolean; readonly onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={props.collapsed ? "展开侧栏" : "收起侧栏"}
      aria-expanded={!props.collapsed}
      data-tooltip={props.collapsed ? "展开侧栏" : "收起侧栏"}
      className={props.collapsed
        ? "flex size-9 shrink-0 items-center justify-center rounded-xl text-secondary hover:bg-hover hover:text-primary"
        : "flex size-7 shrink-0 items-center justify-center rounded-lg text-tertiary hover:bg-hover hover:text-primary"}
      onClick={props.onClick}
    >
      <Icon name="panel-left" className="size-4" />
    </button>
  )
}

function Banner(props: {
  readonly tone: "warn" | "error"
  readonly children: React.ReactNode
  readonly onDismiss?: () => void
  /** 右侧动作/状态：重试按钮、自动重试倒计时。 */
  readonly action?: React.ReactNode
}) {
  return (
    <div
      role="alert"
      className={`mx-5 my-2 flex shrink-0 items-start gap-2.5 rounded-xl border px-4 py-3 text-[12px] leading-5 ${props.tone === "error" ? "border-danger/15 bg-danger-soft text-danger" : "border-warning/15 bg-warning-soft text-warning"}`}
    >
      <Icon name="alert" className="mt-0.5" />
      <span className="min-w-0 flex-1 break-words">{props.children}</span>
      {props.action === undefined ? null : props.action}
      {props.onDismiss === undefined ? null : (
        <button
          className="shrink-0 rounded px-1.5 py-0.5 font-medium hover:bg-danger/5"
          onClick={props.onDismiss}
        >
          知道了
        </button>
      )}
    </div>
  )
}
