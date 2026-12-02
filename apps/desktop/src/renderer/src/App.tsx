import { useCallback, useEffect, useState } from "react"

import { failedInputText, hostUnavailable, submissionFailure } from "@pi/shared-types"
import type { ConversationId, SubappCapabilityName, SubappDiagnosticEvent, SubappInstallation, SubappJobSummary, ViewSnapshot } from "@pi/shared-types"

import { ApprovalBar } from "./components/ApprovalBar.tsx"
import { AssistantAvatar } from "./components/AssistantAvatar.tsx"
import { Composer } from "./components/Composer.tsx"
import { ConversationTree } from "./components/ConversationTree.tsx"
import { Icon } from "./components/Icon.tsx"
import { MessageList } from "./components/MessageList.tsx"
import { HostFailureBanner } from "./components/HostFailureBanner.tsx"
import { ModelSettingsDialog } from "./components/ModelSettingsDialog.tsx"
import { SubappInstallDialog } from "./components/SubappInstallDialog.tsx"
import {
  compactionFailure,
  generationFailure,
  isRunning,
  queuedItems,
  toolSlots,
} from "./docs.ts"
import { invoke, IpcCallError } from "./ipc.ts"
import { toolCallPath, toolResultCallId } from "./docs.ts"
import { conversationAncestors } from "./lib/conversationTree.ts"
import { useConversation } from "./hooks/useConversation.ts"
import { useModelSettings } from "./hooks/useModelSettings.ts"
import { useApprovals, useHost } from "./hooks/useHost.ts"
import { useChanges } from "./hooks/useChanges.ts"
import { useCountdownAt } from "./hooks/useCountdown.ts"
import { useNow } from "./hooks/useNow.ts"
import { useSubmission } from "./hooks/useSubmission.ts"

export function App() {
  // 获取应用信息和状态，host.status 左侧会话列表的汇总信息
  const host = useHost()
  const unavailable = hostUnavailable(host.status)
  // 模型配置（密钥不回显）；保存后只影响新建会话
  const modelSettings = useModelSettings(host.loaded)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // 侧栏收起后保留窄栏，展开按钮始终可发现；偏好在本机持久化。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("pi.sidebar.collapsed") === "true")
  // 应用工坊和会话共用右侧工作区；它是一个完整页面，不使用浮层覆盖当前界面。
  const [subappInstallations, setSubappInstallations] = useState<readonly SubappInstallation[] | undefined>(undefined)
  const [workshopOpen, setWorkshopOpen] = useState(false)
  // 应用工坊展开后会常驻应用列表；侧栏二级菜单只在用户主动收起时折叠。
  const [subappsExpanded, setSubappsExpanded] = useState(true)
  const [activeSubappId, setActiveSubappId] = useState<string>()
  const [subappDiagnostics, setSubappDiagnostics] = useState<readonly SubappDiagnosticEvent[] | undefined>(undefined)
  const [subappJobs, setSubappJobs] = useState<readonly SubappJobSummary[] | undefined>(undefined)
  const [installCandidateId, setInstallCandidateId] = useState(() => new URLSearchParams(window.location.search).get("subappInstall"))
  useEffect(() => window.pi?.subapps.onInstallCandidate(candidateId => setInstallCandidateId(candidateId)), [])
  useEffect(() => {
    localStorage.setItem("pi.sidebar.collapsed", String(sidebarCollapsed))
    // 原生 Subapp View 不在 DOM 内，需要主进程同步它的右侧工作区边界。
    void window.pi?.subapps.setWorkspaceSidebarCollapsed(sidebarCollapsed).catch(() => {})
  }, [sidebarCollapsed])
  // 文件在卡片内被编辑后，用它触发「本轮改动」刷新
  const [changesRevision, setChangesRevision] = useState(0)
  // 当前活动会话的 id【界面： 左侧会话列表的“选中项”】相当于整个界面的数据源指针
  const [selected, setSelected] = useState<ConversationId | undefined>(
    undefined,
  )
  // 操作失败的提示文案
  const [error, setError] = useState<string | undefined>(undefined)
  const refreshSubapps = (): void => {
    const subapps = window.pi?.subapps
    if (subapps === undefined) { setError("主窗口 Subapp Bridge 不可用。"); return }
    void subapps.listInstallations().then(setSubappInstallations).catch(reason => setError(reason instanceof Error ? reason.message : "无法读取子应用列表。"))
  }
  // 首次加载和安装确认后自动刷新：列出已安装应用不要求用户先打开应用工坊。
  useEffect(() => {
    if (!host.loaded) return
    refreshSubapps()
    // 主进程会在窗口就绪前恢复 Runtime；补一次延迟刷新，让 ready 状态及时反映到侧栏。
    const timer = window.setTimeout(refreshSubapps, 800)
    return () => window.clearTimeout(timer)
  }, [host.loaded])
  const openWorkshop = (): void => {
    setWorkshopOpen(true)
    setSubappsExpanded(true)
    setActiveSubappId(undefined)
    refreshSubapps()
  }
  const openSubapp = (installation: SubappInstallation): void => {
    if (installation.state === "disabled" || installation.state === "failed") {
      // 重启后 Runtime 会被收敛为 disabled；从菜单点击应直接恢复，而不是让用户再找工坊。
      void window.pi?.subapps.enableInstallation(installation.installationId)
        .then(async () => {
          await window.pi?.subapps.openUi(installation.installationId)
          setWorkshopOpen(false)
          setActiveSubappId(installation.installationId)
          refreshSubapps()
        })
        .catch(error => {
          setError(error instanceof Error ? error.message : "无法启动子应用。")
          refreshSubapps()
        })
      return
    }
    if (installation.state !== "ready") {
      setError(`应用 ${installation.packageId} 当前不可打开（${installation.state}）。`)
      return
    }
    setWorkshopOpen(false)
    setActiveSubappId(installation.installationId)
    void window.pi?.subapps.openUi(installation.installationId).catch(error => {
      setActiveSubappId(undefined)
      setError(error instanceof Error ? error.message : "无法打开子应用。")
    })
  }
  const closeSubapp = (installationId: string): void => {
    void window.pi?.subapps.closeUi(installationId)
      .then(() => setActiveSubappId(undefined))
      .catch(error => setError(error instanceof Error ? error.message : "无法关闭子应用。"))
  }
  const reloadSubapp = (installationId: string): void => {
    void window.pi?.subapps.reloadUi(installationId)
      .catch(error => setError(error instanceof Error ? error.message : "无法刷新子应用。"))
  }
  const loadSubappJobs = (): void => {
    void window.pi?.subapps.listJobs().then(setSubappJobs).catch(error => setError(error instanceof Error ? error.message : "无法读取子应用 Job。"))
  }
  const loadSubappDiagnostics = (): void => {
    void Promise.all([window.pi?.subapps.listDiagnostics("sdk") ?? [], window.pi?.subapps.listDiagnostics("jobs") ?? []]).then(parts => setSubappDiagnostics(parts.flat().sort((left, right) => right.at - left.at))).catch(error => setError(error instanceof Error ? error.message : "无法读取子应用审计。"))
  }
  const toggleSubapp = (installation: SubappInstallation): void => {
    const subapps = window.pi?.subapps
    if (subapps === undefined) { setError("主窗口 Subapp Bridge 不可用。"); return }
    const action = installation.state === "disabled"
      ? subapps.enableInstallation(installation.installationId)
      : subapps.disableInstallation(installation.installationId)
    void action.then(refreshSubapps).catch(error => setError(error instanceof Error ? error.message : "无法更新子应用状态。"))
  }
  const revokeSubappCapability = (installationId: string, capability: SubappCapabilityName): void => {
    if (!window.confirm(`撤销 ${capability} 后将停止该子应用。是否继续？`)) return
    const subapps = window.pi?.subapps
    if (subapps === undefined) { setError("主窗口 Subapp Bridge 不可用。"); return }
    void subapps.revokeCapabilities(installationId, [capability]).then(refreshSubapps).catch(error => setError(error instanceof Error ? error.message : "无法撤销权限。"))
  }
  const cancelSubappJob = (jobId: string): void => {
    if (!window.confirm("取消该后台任务？")) return
    const subapps = window.pi?.subapps
    if (subapps === undefined) { setError("主窗口 Subapp Bridge 不可用。"); return }
    void subapps.cancelJob(jobId).then(loadSubappJobs).catch(error => setError(error instanceof Error ? error.message : "无法取消子应用 Job。"))
  }
  // 当前界面正在进行的动作，本质是一个互斥锁 + 状态标记
  const [busyAction, setBusyAction] = useState<string | undefined>(undefined)
  // 侧栏树里被折叠起来的会话（展开状态只活在界面内存，重启回到全展开）
  const [collapsed, setCollapsed] = useState<ReadonlySet<ConversationId>>(
    new Set(),
  )
  // 对话内容、流式生成的状态
  const conversation = useConversation(selected, !unavailable)
  // 当前会话还有哪些工具调用在等你批准」
  const approvals = useApprovals(selected, !unavailable)
  // 用于追踪：用户发出去的指令 的生命周期
  const submission = useSubmission(selected, !unavailable)
  // 本轮改动：统计随条目数刷新（一轮结束条目会变），diff 点开才拉
  const changes = useChanges(selected, (conversation.snapshot?.entries.length ?? 0) + changesRevision)

  // react 使用的是【引用比较】底层为 Object.is
  /**
   * 起始会话：等列表拉到之后再选，优先宿主给的起始会话（正常就是根会话），
   * 但它可能已经被删掉——那就退到「最近」的第一条；一条都没有就留空，等用户点「新建会话」。
   */
  useEffect(() => {
    if (selected !== undefined || !host.loaded) return
    const bootstrap = host.info?.rootConversationId
    const exists = bootstrap !== undefined && host.conversations.some((item) => item.id === bootstrap)
    setSelected(exists ? bootstrap : host.conversations[0]?.id)
  }, [host.loaded, host.info, host.conversations, selected])

  /**
   * 会话列表跟着条目走：用户消息落盘后，侧栏标题（第一条用户消息 / 它的摘要）才有内容。
   * 只依赖条数，一次对话里最多刷几次；主进程侧第一条用户消息有缓存，不会重复翻条目。
   */
  useEffect(() => {
    if (conversation.snapshot === undefined) return
    void host.refresh().catch(() => {})
  }, [conversation.snapshot?.entries.length, host.info, host.refresh])

  // 选中的会话必须在树里看得见：父链一律展开
  useEffect(() => {
    const ancestors = conversationAncestors(host.conversations, selected)
    if (ancestors.length === 0) return
    setCollapsed((current) => {
      if (!ancestors.some((id) => current.has(id))) return current
      const next = new Set(current)
      for (const id of ancestors) next.delete(id)
      return next
    })
  }, [host.conversations, selected])

  // 会话只读副本
  const snapshot = conversation.snapshot
  // 会话是否正忙
  const running = !unavailable && snapshot !== undefined && isRunning(snapshot)
  // 正在自动重试的生成失败（来自快照的 pi.live.generation.retry）
  const retryFailure =
    snapshot === undefined ? undefined : generationFailure(snapshot)
  // 本轮提交的终态失败（来自提交追踪，需结合快照校验是否仍属当前上下文）
  const terminalFailure = submissionFailure(submission, snapshot)
  // 重试要复用那次失败的输入原文；拿不到就不给按钮，不猜内容
  const retryText = failedInputText(submission, snapshot)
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
  // 当前选中的会话摘要
  const current = host.conversations.find((item) => item.id === selected)
  /**
   * 当前会话还没说过话 = 它就是「新建会话」留下的那个草稿：
   * 侧栏不列它，也不允许再新建一个（否则会堆出多条看不见的空会话）。
   */
  const draftOpen = current !== undefined && current.title === undefined
  // 「最近」只放已经开始过的会话：有第一条用户消息就有标题；空草稿等发了再说
  const recent = host.conversations.filter((item) => item.title !== undefined)
  // 「新建会话」只在动作在飞时置灰；当前会话还是空草稿时按钮照旧可点，只是点了不再新建（见 create）
  const createDisabled = unavailable || busyAction !== undefined

  /**
   * 所有动作都走同一个错误出口：失败只提示，不改界面状态。这里不需要 useCallback 其实也行
   * 只有在函数标识需要跨渲染保持稳定时才有意义
   */
  const run = useCallback(
    async (label: string, action: () => Promise<void>) => {
      if (unavailable && label !== "重启") return
      setBusyAction(label)
      setError(undefined)
      try {
        await action()
      } catch (cause) {
        if (cause instanceof IpcCallError && cause.code === "SESSION_FAILED") {
          await host.checkHealth().catch(() => {})
        }
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setBusyAction(undefined)
      }
    },
    [unavailable, host.checkHealth],
  )

  const send = (text: string): void => {
    if (selected === undefined) return
    void run("发送", async () => {
      // 提交用户指令
      await invoke("conv.submit", { conversationId: selected, text })
      // 更新会话列表
      await host.refresh()
    })
  }

  const abort = (): void => {
    if (selected === undefined) return
    void run("停止", async () => {
      await invoke("conv.abort", { conversationId: selected })
    })
  }

  const create = (): void => {
    // 从工坊返回并新建/继续会话。
    setWorkshopOpen(false)
    setActiveSubappId(undefined)
    // 已经有一个还没说话的草稿：二次点击直接忽略（按钮不置灰，只是不再新建）
    if (draftOpen) return
    void run("新建", async () => {
      const created = await invoke("conv.create", {})
      await host.refresh()
      setSelected(created.conversationId)
    })
  }

  /**
   * 切会话。如果离开的是一条还没说过话的草稿，它永远不会进「最近」，
   * 留着只会变成看不见的死记录，这里顺手物理删掉（空会话没有条目，删了无副作用；根会话不删）。
   */
  const select = (id: ConversationId): void => {
    setWorkshopOpen(false)
    setActiveSubappId(undefined)
    if (id === selected) return
    const draftId =
      current !== undefined &&
      current.title === undefined &&
      current.id !== host.info?.rootConversationId
        ? current.id
        : undefined
    if (draftId === undefined) {
      setSelected(id)
      return
    }
    void run("切换", async () => {
      await invoke("conv.delete", { conversationId: draftId })
      await host.refresh()
      setSelected(id)
    })
  }

  const fork = (): void => {
    if (selected === undefined) return
    void run("分叉", async () => {
      const forked = await invoke("conv.fork", { conversationId: selected })
      await host.refresh()
      setSelected(forked.conversationId)
    })
  }

  const compact = (): void => {
    if (selected === undefined) return
    void run("压缩", async () => {
      await invoke("conv.compact", { conversationId: selected })
      await host.refresh()
    })
  }

  // 删除只把会话从列表移除；如果删的正是当前打开的，切回根会话
  const remove = (id: ConversationId): void => {
    void run("删除", async () => {
      await invoke("conv.delete", { conversationId: id })
      // 先把列表刷新掉，再清空选中：反过来的话「起始会话」那个 effect 会拿旧列表把删掉的会话又选回来
      await host.refresh()
      // 删的是当前这条（可能就是根会话）：交给那个 effect 重新挑一条
      if (id === selected) setSelected(undefined)
    })
  }

  // 重命名：主进程写进 app.title，回来后重拉列表（标题在列表里）
  const rename = (id: ConversationId, title: string): void => {
    void run("重命名", async () => {
      await invoke("conv.rename", { conversationId: id, title })
      await host.refresh()
    })
  }

  // 置顶 / 取消置顶：只改「最近」的排序偏好
  const pin = (id: ConversationId, pinned: boolean): void => {
    void run(pinned ? "置顶" : "取消置顶", async () => {
      await invoke("conv.pin", { conversationId: id, pinned })
      await host.refresh()
    })
  }

  // 折叠/展开一行的子会话
  const toggle = (id: ConversationId): void => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** 重试：用新的 requestId 重新提交同一段输入（复用旧 id 会命中幂等键，等于没重发）。 */
  const retry = (): void => {
    if (selected === undefined || retryText === undefined) return
    void run("重试", async () => {
      await invoke("conv.submit", {
        conversationId: selected,
        text: retryText,
        requestId: crypto.randomUUID(),
      })
      await host.refresh()
    })
  }

  const reset = (): void => {
    if (selected === undefined) return
    void run("重置", async () => {
      await invoke("conv.reset", { conversationId: selected })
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

      {installCandidateId === null ? null : <SubappInstallDialog candidateId={installCandidateId} onInstalled={refreshSubapps} onClose={() => {
        const url = new URL(window.location.href)
        url.searchParams.delete("subappInstall")
        window.history.replaceState({}, "", url)
        setInstallCandidateId(null)
      }} />}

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
            retryFailure === undefined && retryText !== undefined ? (
              <button
                className="shrink-0 rounded-lg border border-warning/25 px-2.5 py-1 font-medium hover:bg-warning/10 disabled:opacity-50"
                disabled={unavailable || busyAction !== undefined}
                onClick={retry}
                title="用同样的输入重新提交"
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
            ? "flex min-h-0 flex-col items-center border-r border-divider bg-sidebar pb-3 backdrop-blur-xl"
            : "flex min-h-0 flex-col border-r border-divider bg-sidebar px-3.5 pb-4 backdrop-blur-xl"}
        >
          {sidebarCollapsed ? (
            <>
              <div className="pi-sidebar-topbar flex shrink-0 items-center justify-center">
                <SidebarCollapseButton collapsed onClick={() => setSidebarCollapsed(false)} />
              </div>
              <button
                className="mt-2 flex size-9 items-center justify-center rounded-xl bg-surface text-accent shadow-control hover:bg-canvas"
                aria-label="新建会话"
                title="新建会话"
                disabled={createDisabled}
                onClick={create}
              >
                <Icon name="plus" className="size-4" />
              </button>
              <button
                className={`mt-2 flex size-9 items-center justify-center rounded-xl ${workshopOpen ? "bg-selection text-accent" : "text-secondary hover:bg-hover hover:text-accent"}`}
                aria-label="应用工坊"
                title="应用工坊"
                onClick={openWorkshop}
              >
                <Icon name="sparkles" className="size-4" />
              </button>
              <div className="mt-2 flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto py-1">
                {subappInstallations?.map(installation => (
                  <button
                    key={installation.installationId}
                    className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${activeSubappId === installation.installationId ? "bg-selection text-accent" : "text-tertiary hover:bg-hover hover:text-primary"}`}
                    aria-label={installation.packageId}
                    title={installation.packageId}
                    onClick={() => openSubapp(installation)}
                  >
                    <span className="text-[11px] font-semibold">{installation.packageId.slice(0, 1).toUpperCase()}</span>
                  </button>
                ))}
              </div>
              <button
                className="mt-2 flex size-9 shrink-0 items-center justify-center rounded-xl text-secondary hover:bg-hover hover:text-accent"
                aria-label="设置"
                title="设置"
                onClick={() => setSettingsOpen(true)}
              >
                <Icon name="gear" className="size-4" />
              </button>
            </>
          ) : (
            <>
              {/* 顶部拖动区同时承载侧栏切换按钮，品牌行保持独立。 */}
              <div className="pi-sidebar-topbar flex shrink-0 items-center">
                <SidebarCollapseButton collapsed={false} onClick={() => setSidebarCollapsed(true)} />
              </div>
              <div className="pi-titlebar flex h-11 shrink-0 items-center gap-2.5">
                <AssistantAvatar className="size-8 shadow-control" />
                <h1 className="truncate text-[14px] font-semibold tracking-tight">WorkPi</h1>
              </div>
          {/* 侧栏第一行：新建会话。当前会话还没开始（没有标题）时它就是那个草稿，再点无效，但按钮保持正常样式。 */}
          <button
            className={`flex w-full items-center gap-2 rounded-lg border border-control-border/70 bg-surface/65 px-3 py-2 text-left text-[12px] font-medium shadow-control active:bg-subtle ${createDisabled ? "text-tertiary shadow-none" : "text-primary hover:bg-surface hover:text-accent"}`}
            disabled={createDisabled}
            onClick={create}
            title={
              draftOpen
                ? "当前会话还没开始：先发一条消息，再新建"
                : "新建一个空会话"
            }
          >
            <Icon name="plus" className={`size-3.5 ${createDisabled ? "text-tertiary" : "text-accent"}`} />
            新建会话
          </button>
          <div className={`mt-3 rounded-xl border shadow-control ${workshopOpen ? "border-accent/35 bg-accent/[0.06]" : "border-control-border/70 bg-surface/65"}`}>
            <div className="flex items-center">
            <button
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-l-lg px-3 py-2 text-left text-[12px] font-medium ${workshopOpen ? "text-accent" : "text-primary hover:bg-surface hover:text-accent"}`}
              aria-current={workshopOpen ? "page" : undefined}
              onClick={openWorkshop}
              title="打开应用工坊"
            >
              <Icon name="sparkles" className="size-3.5 text-accent" />
              <span className="min-w-0 flex-1">应用工坊</span>
              {subappInstallations === undefined || subappInstallations.length === 0 ? null : (
                <span className="rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] tabular-nums text-accent">{subappInstallations.length}</span>
              )}
            </button>
            <button
                type="button"
                aria-label={subappsExpanded ? "收起子应用" : "展开子应用"}
                aria-expanded={subappsExpanded}
                className="mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-primary"
                onClick={() => setSubappsExpanded(value => !value)}
              >
                <Icon name="chevron" className={`size-3 transition-transform ${subappsExpanded ? "rotate-90" : ""}`} />
              </button>
            </div>
            {subappsExpanded ? <SubappSidebarMenu
              installations={subappInstallations}
              activeId={activeSubappId}
              workshopActive={workshopOpen}
              onOpenWorkshop={openWorkshop}
              onOpenApp={openSubapp}
              onCloseApp={closeSubapp}
              onReloadApp={reloadSubapp}
            /> : null}
          </div>

          <div className="mt-4 flex items-center justify-between px-2">
            <h2 className="text-[12px] font-semibold text-secondary">最近</h2>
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
                selected={selected}
                collapsed={collapsed}
                actions={{ select, delete: remove, rename, pin, toggle }}
                now={now}
              />
            )}
          </div>

          <div className="mt-5 shrink-0 border-t border-divider pt-4">
            <p className="mb-2 px-2 text-[11px] font-medium text-tertiary">
              会话操作
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  {
                    label: "分叉",
                    icon: "branch",
                    action: fork,
                    hint: "从最新一条消息分出新会话",
                  },
                  {
                    label: "压缩",
                    icon: "compress",
                    action: compact,
                    hint: "把长历史压成摘要",
                  },
                  {
                    label: "重置",
                    icon: "reset",
                    action: reset,
                    hint: "清空上下文，不删历史",
                  },
                ] as const
              ).map(button => (
                <button
                  key={button.label}
                  className="flex items-center justify-center gap-1.5 rounded-lg border border-control-border/70 bg-surface/65 px-1.5 py-2 text-[12px] text-secondary shadow-control hover:bg-surface active:bg-subtle"
                  disabled={
                    selected === undefined ||
                    busyAction !== undefined ||
                    running
                  }
                  title={button.hint}
                  onClick={button.action}
                >
                  <Icon name={button.icon} className="size-3.5" />
                  {button.label}
                </button>
              ))}
            </div>
          </div>
          <button
            className="mt-3 flex w-full shrink-0 items-center gap-2 rounded-lg border border-control-border/70 bg-surface/65 px-3 py-2 text-left text-[12px] font-medium text-secondary shadow-control hover:bg-surface hover:text-accent active:bg-subtle"
            onClick={() => setSettingsOpen(true)}
            title="模型与密钥设置"
          >
            <Icon name="gear" className="size-3.5 text-tertiary" />
            设置
          </button>
          <ConversationStatus
            convId={conversation.convId}
            status={conversation.status}
            seq={conversation.seq}
            entries={snapshot?.entries.length ?? 0}
            docs={Object.keys(snapshot?.docs ?? {}).length}
            resyncs={conversation.resyncs}
            stale={conversation.stale}
            onResync={conversation.resync}
          />
            </>
          )}
        </aside>

        <section
          aria-label="Agent 工作区"
          className="flex min-h-0 min-w-0 flex-col bg-canvas"
        >
          {workshopOpen ? (
            <SubappWorkshop
              installations={subappInstallations}
              jobs={subappJobs}
              diagnostics={subappDiagnostics}
              onReturnToConversation={() => setWorkshopOpen(false)}
              onStartConversation={() => setWorkshopOpen(false)}
              onRefresh={refreshSubapps}
              onLoadJobs={loadSubappJobs}
              onLoadDiagnostics={loadSubappDiagnostics}
              onOpenInstallation={(installationId) => {
                void window.pi?.subapps.openUi(installationId).catch(error => setError(error instanceof Error ? error.message : "无法打开子应用。"))
              }}
              onToggleInstallation={toggleSubapp}
              onRevokeCapability={revokeSubappCapability}
              onCancelJob={cancelSubappJob}
            />
          ) : <>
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
            installations={subappInstallations}
            installCandidateId={installCandidateId}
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
            disabled={unavailable || selected === undefined}
            running={running}
            onSend={send}
            onAbort={abort}
          />
          </>}
        </section>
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
      title={props.collapsed ? "展开侧栏" : "收起侧栏"}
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

/** 会话副本状态：并入侧栏底部，不再占用主工作区顶部。 */
function ConversationStatus(props: {
  readonly convId: ConversationId | undefined
  readonly status: string
  readonly seq: number
  readonly entries: number
  readonly docs: number
  readonly resyncs: number
  readonly stale: number
  readonly onResync: () => void
}) {
  return (
    <div aria-label="副本同步状态" className="mt-3 shrink-0 border-t border-divider pt-3 text-[10px] text-tertiary">
      <div className="flex items-center gap-2 px-2">
        <span className="min-w-0 flex-1 truncate font-mono">
          #{props.convId ?? "—"} · {props.status} · seq {props.seq}
        </span>
        <button
        className="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10px] text-secondary hover:bg-hover hover:text-accent"
        onClick={props.onResync}
        title="重新同步会话副本"
      >
        <Icon name="refresh" className="size-3" />
        重连
      </button>
      </div>
      <p className={`mt-1 px-2 font-mono ${props.resyncs === 0 && props.stale === 0 ? "" : "text-warning"}`}>
        entries {props.entries} · docs {props.docs} · 重连 {props.resyncs} · 丢弃 {props.stale}
      </p>
    </div>
  )
}

/** 应用工坊的二级菜单：每个已安装应用一行；停用/失败的应用保留可见状态，但不能启动。 */
function SubappSidebarMenu(props: {
  readonly installations: readonly SubappInstallation[] | undefined
  readonly activeId: string | undefined
  readonly workshopActive: boolean
  readonly onOpenWorkshop: () => void
  readonly onOpenApp: (installation: SubappInstallation) => void
  readonly onCloseApp: (installationId: string) => void
  readonly onReloadApp: (installationId: string) => void
}) {
  return (
    <div className="border-t border-divider/80 px-1.5 py-1.5" role="tree" aria-label="已安装子应用">
      {props.installations === undefined ? (
        <p className="px-2.5 py-1.5 text-[11px] text-tertiary">正在读取应用…</p>
      ) : props.installations.length === 0 ? (
        <p className="px-2.5 py-1.5 text-[11px] leading-4 text-tertiary">还没有子应用</p>
      ) : props.installations.map(installation => {
        const ready = installation.state === "ready"
        const startable = ready || installation.state === "disabled" || installation.state === "failed"
        const active = props.activeId === installation.installationId
        return (
          <div key={installation.installationId} className="group/app flex items-center gap-1">
            <button
              type="button"
              role="treeitem"
              aria-current={active ? "page" : undefined}
              aria-disabled={!startable}
              disabled={!startable}
              title={ready ? `打开 ${installation.packageId}` : startable ? `启动并打开 ${installation.packageId}` : `当前状态：${installation.state}`}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pr-1 pl-8 text-left text-[12px] ${active ? "bg-selection text-accent" : startable ? "text-secondary hover:bg-hover hover:text-primary" : "cursor-default text-tertiary opacity-70"}`}
              onClick={() => props.onOpenApp(installation)}
            >
              <span className={`size-1.5 shrink-0 rounded-full ${ready ? (active ? "bg-accent" : "bg-success") : installation.state === "failed" ? "bg-danger" : "bg-tertiary"}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{installation.packageId}</span>
                <span className="mt-0.5 block truncate text-[10px] text-tertiary">v{installation.packageVersion} · {subappStateLabel(installation.state)}</span>
              </span>
            </button>
            {active ? (
              <div className="mr-1 flex shrink-0 items-center">
                <button
                  type="button"
                  aria-label={`刷新 ${installation.packageId}`}
                  title="刷新子应用"
                  className="flex size-7 items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-primary"
                  onClick={() => props.onReloadApp(installation.installationId)}
                >
                  <Icon name="refresh" className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`关闭 ${installation.packageId}`}
                  title="关闭子应用窗口"
                  className="flex size-7 items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-danger"
                  onClick={() => props.onCloseApp(installation.installationId)}
                >
                  <Icon name="close" className="size-3.5" />
                </button>
              </div>
            ) : null}
          </div>
        )
      })}
      <button
        type="button"
        className={`mt-1 flex w-full items-center gap-2 rounded-md py-1.5 pr-2 pl-8 text-left text-[11px] ${props.workshopActive ? "text-accent" : "text-tertiary hover:bg-hover hover:text-accent"}`}
        onClick={props.onOpenWorkshop}
      >
        <Icon name="plus" className="size-3" />
        管理子应用
      </button>
    </div>
  )
}

function subappStateLabel(state: SubappInstallation["state"]): string {
  return ({ ready: "运行中", disabled: "已停用", failed: "启动失败", starting: "启动中", upgrading: "升级中", installed: "已安装", confirmed: "已确认", candidate: "待确认", removing: "移除中" } as const)[state]
}

function SubappWorkshop(props: {
  readonly installations: readonly SubappInstallation[] | undefined
  readonly jobs: readonly SubappJobSummary[] | undefined
  readonly diagnostics: readonly SubappDiagnosticEvent[] | undefined
  readonly onReturnToConversation: () => void
  readonly onStartConversation: () => void
  readonly onRefresh: () => void
  readonly onLoadJobs: () => void
  readonly onLoadDiagnostics: () => void
  readonly onOpenInstallation: (installationId: string) => void
  readonly onToggleInstallation: (installation: SubappInstallation) => void
  readonly onRevokeCapability: (installationId: string, capability: SubappCapabilityName) => void
  readonly onCancelJob: (jobId: string) => void
}) {
  const installationCount = props.installations?.length ?? 0

  return (
    <>
      <div className="flex shrink-0 items-center gap-3 border-b border-divider px-5 py-2.5 text-[11px] text-tertiary">
        <Icon name="sparkles" className="size-3.5 text-accent" />
        <span className="font-medium text-secondary">应用工坊</span>
        <span>已安装 {installationCount}</span>
        <span>任务 {props.jobs?.length ?? "—"}</span>
        <span>审计 {props.diagnostics?.length ?? "—"}</span>
        <button
          className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-secondary hover:bg-hover hover:text-accent"
          onClick={props.onRefresh}
          title="刷新子应用列表"
        >
          <Icon name="refresh" className="size-3" />
          刷新
        </button>
        <button
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-secondary hover:bg-hover hover:text-accent"
          onClick={props.onReturnToConversation}
        >
          <Icon name="close" className="size-3" />
          返回对话
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto w-full max-w-[var(--pi-content-max)]">
          <section className="mx-auto max-w-2xl text-center">
            <span className="mx-auto flex size-12 items-center justify-center rounded-2xl border border-divider bg-surface text-accent shadow-control">
              <Icon name="sparkles" className="size-6" />
            </span>
            <h2 className="mt-4 text-xl font-semibold tracking-tight">应用工坊</h2>
            <p className="mt-2 text-[13px] leading-6 text-secondary">
              在对话中描述你的需求，Agent 会在本机工作区创建隔离运行的子应用；安装、权限和运行状态都在这里管理。
            </p>
            <button
              className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-medium text-white shadow-control hover:bg-accent-hover active:bg-accent-active"
              onClick={props.onStartConversation}
            >
              <Icon name="message" className="size-3.5" />
              开始创建应用
            </button>
          </section>

          <div className="mt-9 grid gap-4 xl:grid-cols-2">
            <section className="rounded-xl border border-divider bg-surface/60 p-4 shadow-control">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="font-medium">已安装应用</h3>
                  <p className="mt-1 text-[11px] text-tertiary">可启动、停用或撤销已授权的能力。</p>
                </div>
                <button className="text-[11px] text-accent hover:underline" onClick={props.onRefresh}>刷新</button>
              </div>
              <div className="mt-4 space-y-2">
                {props.installations === undefined ? (
                  <p className="py-2 text-[12px] text-secondary">正在读取已安装应用…</p>
                ) : props.installations.length === 0 ? (
                  <p className="py-2 text-[12px] text-secondary">尚未安装应用。先在对话中告诉 Agent 你想创建什么。</p>
                ) : props.installations.map((installation) => (
                  <div key={installation.installationId} className="rounded-lg border border-divider bg-canvas/60 p-3">
                    <div className="flex items-start gap-3">
                      <button
                        className="min-w-0 flex-1 text-left disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={installation.state !== "ready"}
                        title={`Package hash: ${installation.packageHash}`}
                        onClick={() => props.onOpenInstallation(installation.installationId)}
                      >
                        <span className="block truncate font-medium">{installation.packageId} <span className="font-normal text-secondary">v{installation.packageVersion}</span></span>
                        <span className="mt-1 block text-[11px] text-tertiary">{installation.state} · {new Date(installation.updatedAt).toLocaleString()}</span>
                      </button>
                      <button
                        className="rounded border border-control-border px-2 py-1 text-[11px] text-secondary hover:bg-subtle hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={installation.state !== "ready" && installation.state !== "disabled"}
                        onClick={() => props.onToggleInstallation(installation)}
                      >
                        {installation.state === "disabled" ? "启用" : "停用"}
                      </button>
                    </div>
                    {installation.grant.capabilities.length === 0 ? null : (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {installation.grant.capabilities.map((capability) => (
                          <button
                            key={capability}
                            className="rounded bg-toolbar px-1.5 py-0.5 text-[10px] text-secondary hover:text-primary"
                            title="撤销此权限"
                            onClick={() => props.onRevokeCapability(installation.installationId, capability)}
                          >
                            {capability} ×
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>

            <div className="grid gap-4">
              <section className="rounded-xl border border-divider bg-surface/60 p-4 shadow-control">
                <div className="flex items-center justify-between gap-3">
                  <div><h3 className="font-medium">后台任务</h3><p className="mt-1 text-[11px] text-tertiary">查看运行中的 Job，并按需取消。</p></div>
                  <button className="text-[11px] text-accent hover:underline" onClick={props.onLoadJobs}>查看任务</button>
                </div>
                {props.jobs === undefined ? <p className="mt-4 text-[12px] text-secondary">尚未读取任务。</p> : props.jobs.length === 0 ? <p className="mt-4 text-[12px] text-secondary">暂无后台任务。</p> : (
                  <ul className="mt-4 space-y-2">
                    {props.jobs.map((job) => <li key={job.jobId} className="flex items-center gap-2 rounded-lg border border-divider bg-canvas/60 p-2 text-[11px]"><div className="min-w-0 flex-1"><span className="font-medium">{job.installationId}</span><span className="ml-2 text-secondary">{job.state} · 尝试 {job.attempt}</span>{job.progress === undefined ? null : <span className="ml-2 text-tertiary">进度 {job.progress.current}{job.progress.total === undefined ? "" : `/${job.progress.total}`}</span>}</div><button className="text-secondary hover:text-danger disabled:opacity-50" disabled={job.state !== "queued" && job.state !== "running"} onClick={() => props.onCancelJob(job.jobId)}>取消</button></li>)}
                  </ul>
                )}
              </section>

              <section className="rounded-xl border border-divider bg-surface/60 p-4 shadow-control">
                <div className="flex items-center justify-between gap-3">
                  <div><h3 className="font-medium">运行与审计</h3><p className="mt-1 text-[11px] text-tertiary">查看 Host 投影后的脱敏 SDK 和 Job 事件。</p></div>
                  <button className="text-[11px] text-accent hover:underline" onClick={props.onLoadDiagnostics}>查看审计</button>
                </div>
                {props.diagnostics === undefined ? <p className="mt-4 text-[12px] text-secondary">尚未读取审计记录。</p> : props.diagnostics.length === 0 ? <p className="mt-4 text-[12px] text-secondary">暂无可展示的脱敏审计事件。</p> : (
                  <ul className="mt-4 max-h-32 space-y-2 overflow-y-auto text-[11px]">
                    {props.diagnostics.map((event, index) => <li key={`${event.at}-${event.installationId}-${index}`} className="rounded-lg border border-divider bg-canvas/60 p-2"><span className="font-medium">{event.installationId}</span><span className="ml-2 text-tertiary">{new Date(event.at).toLocaleString()}</span><span className="ml-2 text-secondary">{event.operation ?? event.state ?? event.outcome ?? "event"}</span></li>)}
                  </ul>
                )}
              </section>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}

/**
 * 本轮工具调用涉及到的文件路径（去重、保序）。
 * 非 git 工作区没有 diff，但至少能告诉用户“这轮动了哪些文件”——这些路径本来就在条目里，不用落库。
 */
function touchedPaths(snapshot: ViewSnapshot | undefined): readonly string[] {
  if (snapshot === undefined) return []
  const paths: string[] = []
  for (const entry of snapshot.entries) {
    const callId = toolResultCallId(entry)
    if (callId === undefined) continue
    const path = toolCallPath(snapshot, callId)
    if (path !== undefined && !paths.includes(path)) paths.push(path)
  }
  return paths
}
