import type { SubappInstallation } from "@pi/shared-types"

import { Icon } from "./Icon.tsx"

/** 应用工坊的二级菜单；需要修复的应用保留可见状态。 */
export function SubappSidebarMenu(props: {
  readonly installations: readonly SubappInstallation[] | undefined
  readonly activeId: string | undefined
  readonly workshopActive: boolean
  readonly onOpenWorkshop: () => void
  readonly onOpenApp: (installation: SubappInstallation) => void
  readonly onCloseApp: (installationId: string) => void
  readonly onReloadApp: (installationId: string) => void
  readonly onUninstallApp: (installationId: string) => void
  readonly uninstallingId: string | undefined
}) {
  return (
    <div className="px-1.5 py-1" role="tree" aria-label="已安装子应用">
      {props.installations === undefined ? (
        <p className="px-2.5 py-1.5 text-[11px] text-tertiary">正在读取应用…</p>
      ) : props.installations.length === 0 ? (
        <p className="px-2.5 py-1.5 text-[11px] leading-4 text-tertiary">还没有子应用</p>
      ) : props.installations.map(installation => {
        const ready = installation.state === "ready"
        const startable = (ready || installation.state === "disabled" || installation.state === "failed") && installation.recovery?.retryAllowed !== false
        const active = props.activeId === installation.installationId
        return (
          <div key={installation.installationId} className="group/app flex items-center gap-1">
            <button
              type="button"
              role="treeitem"
              aria-current={active ? "page" : undefined}
              aria-disabled={!startable}
              disabled={!startable}
              title={installation.recovery?.message ?? (ready ? `打开 ${installation.packageId}` : startable ? `启动并打开 ${installation.packageId}` : `当前状态：${installation.state}`)}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg py-2 pr-1 pl-8 text-left text-[12px] ${active ? "bg-selection text-accent" : startable ? "text-secondary hover:bg-hover hover:text-primary" : "cursor-default text-tertiary opacity-70"}`}
              onClick={() => props.onOpenApp(installation)}
            >
              <span className={`size-1.5 shrink-0 rounded-full ${ready ? (active ? "bg-accent" : "bg-success") : installation.state === "failed" ? "bg-danger" : "bg-tertiary"}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{installation.packageId}</span>
                <span className="mt-0.5 block truncate text-[10px] text-tertiary">v{installation.packageVersion} · {installation.recovery === undefined ? subappStateLabel(installation.state) : "升级中断"}</span>
              </span>
            </button>
              <div className={`mr-1 flex shrink-0 items-center ${active ? "" : "opacity-0 group-hover/app:opacity-100 focus-within:opacity-100"}`}>
              {active ? <>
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
              </> : null}
                <button
                  type="button"
                  aria-label={`卸载 ${installation.packageId} v${installation.packageVersion}`}
                  title="卸载子应用"
                  disabled={props.uninstallingId !== undefined}
                  className="flex size-7 items-center justify-center rounded-md text-tertiary hover:bg-hover hover:text-danger disabled:opacity-50"
                  onClick={() => props.onUninstallApp(installation.installationId)}
                >
                  <Icon name="trash" className="size-3.5" />
                </button>
              </div>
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
