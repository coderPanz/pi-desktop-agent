import { subappPhases } from "../lib/subappProgress.ts"
import type { SubappPhase, SubappProgress, SubappStepStatus } from "../lib/subappProgress.ts"
import { Icon } from "./Icon.tsx"

const phaseNames: Record<SubappPhase, string> = {
  understanding: "需求理解", planning: "方案规划", building: "应用构建", verifying: "调试验证", finished: "创建完成",
}
const statusNames: Record<SubappStepStatus, string> = {
  pending: "未开始", active: "进行中", completed: "已完成", failed: "失败", waiting: "等待继续",
}
const widths = ["w-0", "w-1/5", "w-2/5", "w-3/5", "w-4/5", "w-full"] as const

function stepStatus(task: SubappProgress): string {
  const step = task.steps[task.current]
  return task.current === "finished" && step.status === "waiting" ? "待安装" : statusNames[step.status]
}

/** 固定在会话顶部；收起时只占一行，展开的详情覆盖消息区并独立滚动。 */
export function SubappCreationProgress({ tasks }: { readonly tasks: readonly SubappProgress[] }) {
  const ordered = [...tasks].sort((left, right) => {
    const active = Number(right.steps[right.current].status === "active") - Number(left.steps[left.current].status === "active")
    return active || right.lastEventId - left.lastEventId
  })
  const task = ordered[0]
  if (task === undefined) return null
  const current = task.steps[task.current]
  const completed = subappPhases.filter(phase => task.steps[phase].status === "completed").length
  return (
    <details className="relative z-20 shrink-0 border-b border-divider bg-surface" aria-label="SubApp 创建进度">
      <summary className="mx-auto flex min-h-12 w-full max-w-[var(--pi-content-max)] items-center gap-3 px-6 py-2.5 text-left hover:bg-hover">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-divider bg-subtle text-primary"><Icon name="subapp" className="size-3.5" /></span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2 text-[12px]">
            <span className="truncate font-semibold text-primary" data-tooltip={task.name}>{task.name}</span>
            {ordered.length > 1 ? <span className="shrink-0 text-[11px] text-tertiary">+{ordered.length - 1}</span> : null}
            <span className="shrink-0 text-tertiary">·</span>
            <span className="truncate text-secondary">{phaseNames[task.current]}</span>
            <span className="hidden shrink-0 text-tertiary sm:inline">{stepStatus(task)}</span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span role="progressbar" aria-label={`${task.name}已完成阶段`} aria-valuemin={0} aria-valuemax={subappPhases.length} aria-valuenow={completed} className={`relative h-1 w-14 overflow-hidden rounded-full bg-selection sm:w-20 ${current.status === "active" ? "pi-subapp-progress-active" : ""}`}>
            <span className={`block h-full rounded-full bg-accent transition-[width] duration-500 ${widths[completed]}`} />
          </span>
          <span className="text-[11px] tabular-nums text-tertiary">{completed}/{subappPhases.length}</span>
        </span>
        <Icon name="chevron" className="pi-disclosure size-3 text-tertiary" />
      </summary>
      <div className="absolute top-full right-0 left-0 px-4 pt-2 sm:px-6">
        <div className="mx-auto max-h-[min(60vh,34rem)] w-full max-w-[var(--pi-content-max)] overflow-y-auto rounded-2xl border border-control-border bg-surface shadow-input">
          <div className="px-5 py-4 sm:px-6">
            <div className="flex items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-divider bg-subtle text-primary"><Icon name="subapp" /></span>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold tracking-[0.08em] text-tertiary">SUBAPP 创建任务</p>
                <h3 className="mt-1 truncate text-[15px] font-semibold text-primary" data-tooltip={task.name}>{task.name}</h3>
              </div>
              <span className="rounded-full border border-divider bg-subtle px-2 py-0.5 text-[11px] text-secondary">{stepStatus(task)}</span>
            </div>
            <TaskDetails task={task} />
          </div>
          {ordered.length > 1 ? <div className="border-t border-divider bg-toolbar/70 px-5 py-4 sm:px-6">
            <p className="mb-2 text-[11px] font-medium text-tertiary">本会话的其他任务</p>
            {ordered.slice(1).map(other => <details key={other.anchorId} className="border-t border-divider first:border-t-0">
              <summary className="flex items-center gap-2 py-3 text-[12px] text-secondary hover:text-primary">
                <span className="min-w-0 flex-1 truncate font-medium">{other.name}</span>
                <span className="shrink-0 text-tertiary">{phaseNames[other.current]} · {stepStatus(other)}</span>
                <Icon name="chevron" className="pi-disclosure size-3 text-tertiary" />
              </summary>
              <TaskDetails task={other} />
            </details>)}
          </div> : null}
        </div>
      </div>
    </details>
  )
}

function TaskDetails({ task }: { readonly task: SubappProgress }) {
  return <div className="mt-4">
    <ol className="space-y-3">
      {subappPhases.map((phase, index) => {
        const step = task.steps[phase]
        return <li key={phase} className="flex items-start gap-3">
          <span className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px] ${step.status === "completed" ? "border-accent bg-accent text-surface" : step.status === "failed" ? "border-accent text-primary" : step.status === "active" ? "border-accent bg-subtle text-primary" : "border-control-border text-tertiary"}`}>
            {step.status === "completed" ? <Icon name="check" className="size-3" /> : step.status === "failed" ? <Icon name="alert" className="size-3" /> : index + 1}
          </span>
          <div className="min-w-0 flex-1"><div className="flex items-center gap-2"><span className={`text-[12px] font-medium ${step.status === "pending" ? "text-tertiary" : "text-primary"}`}>{phaseNames[phase]}</span><span className="text-[11px] text-tertiary">{phase === "finished" && step.status === "waiting" ? "待安装" : statusNames[step.status]}</span></div>{step.description === "" ? null : <p className="mt-1 text-[12px] leading-5 break-words text-secondary">{step.description}</p>}</div>
        </li>
      })}
    </ol>
    {task.records.length === 0 ? null : <div className="mt-4 border-t border-divider pt-3"><p className="mb-2 text-[11px] font-medium text-tertiary">执行记录 · {task.records.length}</p><ol className="space-y-1.5">{task.records.map(record => <li key={record.id} className="text-[11px] leading-5 break-words text-secondary"><span className="mr-2 text-tertiary">{phaseNames[record.phase]}</span>{record.description}</li>)}</ol></div>}
  </div>
}
