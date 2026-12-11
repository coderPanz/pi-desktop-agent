import { useCallback, useRef, useState } from "react"

import type { ModelSettingsView, SubappInstallation } from "@pi/shared-types"

import { ActionMenu, ActionMenuItem } from "./ActionMenu.tsx"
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
  readonly onRenameApp: (installationId: string, name: string) => void
  readonly models: ModelSettingsView["models"]
  readonly defaultModelId: string | undefined
  readonly onSetAiModel: (installationId: string, modelId: string | null) => void
  readonly onUninstallApp: (installationId: string) => void
  readonly uninstallingId: string | undefined
}) {
  const [menu, setMenu] = useState<{ readonly id: string; readonly anchor: DOMRect; readonly mode: "actions" | "models" } | undefined>()
  const [renamingId, setRenamingId] = useState<string>()
  const renameInput = useRef<HTMLInputElement>(null)
  const renameCancelled = useRef(false)
  const closeMenu = useCallback(() => setMenu(undefined), [])
  const commitRename = (installation: SubappInstallation): void => {
    const name = (renameInput.current?.value ?? "").trim()
    setRenamingId(undefined)
    if (name !== "" && name !== (installation.displayName ?? installation.packageId)) props.onRenameApp(installation.installationId, name)
  }

  return (
    <div className="py-0.5" role="tree" aria-label="已安装子应用">
      {props.installations === undefined ? (
        <p className="px-2.5 py-1.5 text-[11px] text-tertiary">正在读取应用…</p>
      ) : props.installations.length === 0 ? (
        <p className="px-2.5 py-1.5 text-[11px] leading-4 text-tertiary">还没有子应用</p>
      ) : props.installations.map(installation => {
        const ready = installation.state === "ready"
        const startable = (ready || installation.state === "disabled" || installation.state === "failed") && installation.recovery?.retryAllowed !== false
        const active = props.activeId === installation.installationId
        const hasAi = installation.grant.capabilities.includes("ai.run")
        const name = installation.displayName ?? installation.packageId
        return (
          <div key={installation.installationId} className="group/app flex items-center gap-1">
            {renamingId === installation.installationId ? (
              <form className="min-w-0 flex-1 py-1.5 pr-1 pl-9" onSubmit={event => { event.preventDefault(); commitRename(installation) }}>
                <input
                  ref={renameInput}
                  autoFocus
                  defaultValue={name}
                  maxLength={80}
                  aria-label={`重命名 ${name}`}
                  className="pi-field pi-field--rename w-full"
                  onFocus={event => event.currentTarget.select()}
                  onBlur={() => {
                    if (renameCancelled.current) { renameCancelled.current = false; return }
                    commitRename(installation)
                  }}
                  onKeyDown={event => {
                    if (event.key !== "Escape") return
                    event.preventDefault()
                    renameCancelled.current = true
                    setRenamingId(undefined)
                  }}
                />
              </form>
            ) : <>
            <button
              type="button"
              role="treeitem"
              aria-current={active ? "page" : undefined}
              aria-disabled={!startable}
              disabled={!startable}
              data-tooltip={installation.recovery?.message ?? (ready ? `打开 ${name}` : startable ? `启动并打开 ${name}` : `当前状态：${installation.state}`)}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg py-1.5 pr-1 pl-9 text-left text-[12px] ${active ? "bg-selection text-primary" : startable ? "text-secondary hover:bg-hover hover:text-primary" : "cursor-default text-tertiary opacity-70"}`}
              onClick={() => props.onOpenApp(installation)}
            >
              <span className={`size-1.5 shrink-0 rounded-full ${ready ? (active ? "bg-accent" : "bg-success") : installation.state === "failed" ? "bg-danger" : "bg-tertiary"}`} />
              <span className="min-w-0 flex-1 truncate font-semibold">{name}</span>
            </button>
            <button
              type="button"
              data-subapp-menu=""
              aria-label={`${name} 的操作`}
              aria-haspopup="menu"
              aria-expanded={menu?.id === installation.installationId}
              data-tooltip="子应用操作"
              className={`mr-1 flex size-7 shrink-0 items-center justify-center rounded-md text-secondary hover:bg-hover hover:text-primary focus-visible:opacity-100 ${active || menu?.id === installation.installationId ? "opacity-100" : "opacity-0 group-hover/app:opacity-100"}`}
              onClick={event => {
                const anchor = event.currentTarget.getBoundingClientRect()
                setMenu(current => current?.id === installation.installationId ? undefined : { id: installation.installationId, anchor, mode: "actions" })
              }}
            >
              <Icon name="more" className="size-5" />
            </button>
            {menu?.id === installation.installationId ? (
              <ActionMenu key={menu.mode} anchor={menu.anchor} height={menu.mode === "models" ? Math.min(300, 40 + props.models.length * 32) : (active ? 144 : 72) + (hasAi ? 36 : 0)} label={menu.mode === "models" ? `${name} 的模型` : `${name} 的操作`} triggerSelector="[data-subapp-menu]" align="end" onClose={closeMenu}>
                {menu.mode === "models" ? <>
                  <ActionMenuItem icon={installation.aiModelId === undefined ? "check" : "model"} label="使用默认模型" hint={props.defaultModelId === undefined ? "当前未配置默认模型" : `默认模型：${props.defaultModelId}`} onClick={() => { closeMenu(); props.onSetAiModel(installation.installationId, null) }} />
                  {props.models.map(model => <ActionMenuItem key={model.id} icon={installation.aiModelId === model.id ? "check" : "model"} label={model.name} hint={model.id} onClick={() => { closeMenu(); props.onSetAiModel(installation.installationId, model.id) }} />)}
                </> : <>
                {active ? <>
                  <ActionMenuItem icon="refresh" label="刷新" hint="刷新子应用" onClick={() => { closeMenu(); props.onReloadApp(installation.installationId) }} />
                  <ActionMenuItem icon="close" label="关闭" hint="关闭子应用窗口" onClick={() => { closeMenu(); props.onCloseApp(installation.installationId) }} />
                </> : null}
                {hasAi ? <ActionMenuItem icon="model" label="切换模型" hint="选择此应用使用的 AI 模型" onClick={() => setMenu({ ...menu, mode: "models" })} /> : null}
                <ActionMenuItem icon="pencil" label="重命名" hint="更改侧栏显示的名称" onClick={() => { closeMenu(); renameCancelled.current = false; setRenamingId(installation.installationId) }} />
                <ActionMenuItem icon="trash" label="卸载" hint="卸载子应用" danger disabled={props.uninstallingId !== undefined} onClick={() => { closeMenu(); props.onUninstallApp(installation.installationId) }} />
                </>}
              </ActionMenu>
            ) : null}
            </>}
          </div>
        )
      })}
      <button
        type="button"
        className={`mt-0.5 flex w-full items-center gap-2 rounded-lg py-1.5 pr-2 pl-9 text-left text-[11px] ${props.workshopActive ? "text-primary" : "text-tertiary hover:bg-hover hover:text-primary"}`}
        onClick={props.onOpenWorkshop}
      >
        <Icon name="plus" className="size-3" />
        管理子应用
      </button>
    </div>
  )
}
