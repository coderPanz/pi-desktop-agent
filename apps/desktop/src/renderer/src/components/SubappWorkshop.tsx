import type { SubappCapabilityName, SubappDiagnosticEvent, SubappInstallation, SubappJobSummary } from "@pi/shared-types"

import { Icon } from "./Icon.tsx"

export function SubappWorkshop(props: {
  readonly installations: readonly SubappInstallation[] | undefined
  readonly jobs: readonly SubappJobSummary[] | undefined
  readonly clearingJobsId: string | undefined
  readonly jobNotice: string | undefined
  readonly diagnostics: readonly SubappDiagnosticEvent[] | undefined
  readonly canRotateSigning: boolean
  readonly rotatingSigning: boolean
  readonly signingNotice: string | undefined
  readonly onReturnToConversation: () => void
  readonly onStartConversation: () => void
  readonly onRefresh: () => void
  readonly onLoadJobs: () => void
  readonly onLoadDiagnostics: () => void
  readonly onOpenInstallation: (installation: SubappInstallation) => void
  readonly onToggleInstallation: (installation: SubappInstallation) => void
  readonly onRevokeCapability: (installationId: string, capability: SubappCapabilityName) => void
  readonly onCancelJob: (jobId: string) => void
  readonly onClearCompletedJobs: (installationId: string) => void
  readonly onRotateSigning: () => void
}) {
  const installationCount = props.installations?.length ?? 0

  return (
    <>
      <div className="pi-titlebar flex h-14 shrink-0 items-center gap-3 border-b border-divider px-6 text-[11px] text-tertiary">
        <Icon name="subapp" className="size-3.5 text-accent" />
        <span className="font-medium text-secondary">应用工坊</span>
        <span className="rounded-full bg-subtle px-2 py-0.5">已安装 {installationCount}</span>
        <button
          className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-secondary hover:bg-hover hover:text-accent"
          onClick={props.onRefresh}
          data-tooltip="刷新子应用列表"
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

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-10">
        <div className="mx-auto w-full max-w-[var(--pi-content-max)]">
          <section className="rounded-2xl border border-accent/10 bg-selection/45 p-6 sm:p-8">
            <div className="flex flex-wrap items-start justify-between gap-5">
              <div className="max-w-lg">
                <span className="flex size-10 items-center justify-center rounded-xl bg-surface text-accent shadow-control">
                  <Icon name="sparkles" className="size-5" />
                </span>
                <h2 className="mt-5 text-[22px] font-semibold tracking-tight">让想法变成应用</h2>
                <p className="mt-2 text-[13px] leading-6 text-secondary">在对话中描述你的需求，创建专属于你的应用。在这里管理安装、权限和运行状态。</p>
              </div>
              <button
                className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-[12px] font-medium text-white shadow-control hover:bg-accent-hover active:bg-accent-active"
                onClick={props.onStartConversation}
              >
                <Icon name="plus" className="size-3.5" />
                创建应用
              </button>
            </div>
          </section>

          <div className="mt-6 grid gap-4 xl:grid-cols-2">
            <section className="rounded-2xl border border-divider bg-surface p-5 shadow-control">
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
                        data-tooltip={`Package hash: ${installation.packageHash}`}
                        onClick={() => props.onOpenInstallation(installation)}
                      >
                        <span className="block truncate font-medium">{installation.displayName ?? installation.packageId} <span className="font-normal text-secondary">v{installation.packageVersion}</span></span>
                        <span className="mt-1 block text-[11px] text-tertiary">{installation.state} · {new Date(installation.updatedAt).toLocaleString()}</span>
                      </button>
                      <button
                        className="rounded border border-control-border px-2 py-1 text-[11px] text-secondary hover:bg-subtle hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={(installation.state !== "ready" && installation.state !== "disabled" && installation.state !== "failed") || installation.recovery?.retryAllowed === false}
                        onClick={() => props.onToggleInstallation(installation)}
                      >
                        {installation.recovery !== undefined ? "重试升级" : installation.state === "disabled" || installation.state === "failed" ? "启用" : "停用"}
                      </button>
                    </div>
                    <button className="mt-2 text-[11px] text-secondary hover:text-danger disabled:opacity-50" disabled={props.clearingJobsId !== undefined} onClick={() => props.onClearCompletedJobs(installation.installationId)}>{props.clearingJobsId === installation.installationId ? "正在清理…" : "清理已结束的应用任务"}</button>
                    {installation.recovery === undefined ? null : <p className="mt-2 text-[11px] leading-5 text-danger">{installation.recovery.message}</p>}
                    {installation.grant.capabilities.every(capability => capability === "network.fetch" || capability === "network.directFetch") ? null : (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {installation.grant.capabilities.filter(capability => capability !== "network.fetch" && capability !== "network.directFetch").map((capability) => (
                          <button
                            key={capability}
                            className="inline-flex items-center gap-1 rounded bg-toolbar px-1.5 py-0.5 text-[10px] text-secondary hover:text-primary"
                            aria-label={`撤销 ${capability} 权限`}
                            data-tooltip="撤销此权限"
                            onClick={() => props.onRevokeCapability(installation.installationId, capability)}
                          >
                            {capability}<Icon name="close" className="size-3" />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>

            <div className="grid gap-4">
              {!props.canRotateSigning ? null : (
                <section className="rounded-2xl border border-divider bg-surface p-5 shadow-control">
                  <div className="flex items-center justify-between gap-3">
                    <div><h3 className="font-medium">本机签名</h3><p className="mt-1 text-[11px] text-tertiary">更换未来构建使用的签名密钥。</p></div>
                    <button className="text-[11px] text-accent hover:underline disabled:opacity-50" disabled={props.rotatingSigning} onClick={props.onRotateSigning}>{props.rotatingSigning ? "正在轮换…" : "轮换密钥"}</button>
                  </div>
                  {props.signingNotice === undefined ? null : <p role="status" className="mt-3 text-[11px] text-secondary">{props.signingNotice}</p>}
                </section>
              )}
              <section className="rounded-2xl border border-divider bg-surface p-5 shadow-control">
                <div className="flex items-center justify-between gap-3">
                  <div><h3 className="font-medium">后台任务</h3><p className="mt-1 text-[11px] text-tertiary">查看和管理应用的后台任务。</p></div>
                  <button className="text-[11px] text-accent hover:underline" onClick={props.onLoadJobs}>查看任务</button>
                </div>
                {props.jobs === undefined ? <p className="mt-4 text-[12px] text-secondary">尚未读取任务。</p> : props.jobs.length === 0 ? <p className="mt-4 text-[12px] text-secondary">暂无后台任务。</p> : (
                  <ul className="mt-4 space-y-2">
                    {props.jobs.map((job) => <li key={job.jobId} className="flex items-center gap-2 rounded-lg border border-divider bg-canvas/60 p-2 text-[11px]"><div className="min-w-0 flex-1"><span className="font-medium">{job.installationId}</span><span className="ml-2 text-secondary">{job.state} · 尝试 {job.attempt}</span>{job.progress === undefined ? null : <span className="ml-2 text-tertiary">进度 {job.progress.current}{job.progress.total === undefined ? "" : `/${job.progress.total}`}</span>}</div><button className="text-secondary hover:text-danger disabled:opacity-50" disabled={job.state !== "queued" && job.state !== "running"} onClick={() => props.onCancelJob(job.jobId)}>取消</button></li>)}
                  </ul>
                )}
                {props.jobNotice === undefined ? null : <p role="status" className="mt-3 text-[11px] text-secondary">{props.jobNotice}</p>}
              </section>

              <section className="rounded-2xl border border-divider bg-surface p-5 shadow-control">
                <div className="flex items-center justify-between gap-3">
                  <div><h3 className="font-medium">运行与审计</h3><p className="mt-1 text-[11px] text-tertiary">查看应用的运行和权限活动。</p></div>
                  <button className="text-[11px] text-accent hover:underline" onClick={props.onLoadDiagnostics}>查看审计</button>
                </div>
                {props.diagnostics === undefined ? <p className="mt-4 text-[12px] text-secondary">尚未读取审计记录。</p> : props.diagnostics.length === 0 ? <p className="mt-4 text-[12px] text-secondary">暂无可展示的脱敏审计事件。</p> : (
                  <ul className="mt-4 max-h-32 space-y-2 overflow-y-auto text-[11px]">
                    {props.diagnostics.map((event, index) => <li key={`${event.at}-${event.installationId}-${index}`} className="rounded-lg border border-divider bg-canvas/60 p-2"><span className="font-medium">{event.installationId}</span><span className="ml-2 text-tertiary">{new Date(event.at).toLocaleString()}</span><span className="ml-2 text-secondary">{event.operation ?? event.state ?? "event"}{event.outcome ? ` · ${event.outcome}` : ""}{event.code ? ` · ${event.code}` : ""}{event.usage ? ` · UTC 当日 AI ${event.usage.aiTokens} tokens · 网络 ${event.usage.networkBytes} B · Blob 写入 ${event.usage.blobBytes} B` : ""}</span></li>)}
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
