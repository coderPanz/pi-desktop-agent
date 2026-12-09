import { useEffect, useRef, useState } from "react"

import type { ConversationId, ConversationSummary } from "@pi/shared-types"

import { relativeTime } from "../lib/time.ts"
import { ConversationDeleteCard } from "./ConversationDeleteCard.tsx"
import { ConversationMenu } from "./ConversationMenu.tsx"
import { Icon } from "./Icon.tsx"

export type ConversationRowActions = {
  readonly select: (id: ConversationId) => void
  readonly delete: (id: ConversationId) => void
  readonly rename: (id: ConversationId, title: string) => void
  readonly pin: (id: ConversationId, pinned: boolean) => void
  /** 折叠/展开子会话；没有子会话的行不会调它。 */
  readonly toggle: (id: ConversationId) => void
}

/** 有子会话时给出，`collapsed` 决定箭头方向。 */
export type ConversationBranch = { readonly collapsed: boolean }

export type ConversationRowProps = {
  readonly item: ConversationSummary
  readonly active: boolean
  /** 正在运行的会话与根会话不给删除入口：中断归「停止」，根会话是界面兜底。 */
  readonly deletable: boolean
  /** 不能删的原因（根会话 / 运行中）：直接显示在菜单里，禁用的按钮不会弹 title 提示。 */
  readonly deleteBlockedReason?: string
  /** 层级，0 为顶层；只影响缩进。 */
  readonly depth: number
  readonly branch: ConversationBranch | undefined
  readonly actions: ConversationRowActions
  /** 算相对时间的「现在」；由列表统一给，避免每行各走一个定时器。 */
  readonly now: number
}

/**
 * 树的每一行：折叠箭头 + 选中区 + 「…」菜单并列（按钮不能嵌套）。
 * 菜单里是删除（浮层二次确认）/ 置顶 / 重命名；重命名在行内变成输入框，Enter 保存、Esc 取消、点别处保存。
 */
export function ConversationRow({ item, active, deletable, deleteBlockedReason, depth, branch, actions, now }: ConversationRowProps) {
  // 删除确认浮层贴着的那一行（行在滚动/重排后位置会失效，所以收起而不是跟随重算）
  const [confirmAt, setConfirmAt] = useState<DOMRect | undefined>(undefined)
  const [renaming, setRenaming] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<DOMRect | undefined>(undefined)
  const input = useRef<HTMLInputElement>(null)
  // Esc 取消时输入框卸载也会触发 blur，用这个标记跳过那一次提交
  const cancelled = useRef(false)
  const stamp = relativeTime(item.updatedAt, now)

  useEffect(() => {
    if (active) row.current?.scrollIntoView({ block: "nearest" })
  }, [active])

  const commitRename = (): void => {
    const next = (input.current?.value ?? "").trim()
    setRenaming(false)
    if (next === "" || next === item.title) return
    actions.rename(item.id, next)
  }

  return (
    <div ref={row} className={`group flex items-start gap-0.5 rounded-lg ${INDENT[depth] ?? INDENT[INDENT.length - 1]} ${active ? "bg-selection" : "hover:bg-hover"}`}>
      {branch === undefined ? (
        <span className="w-5 shrink-0" aria-hidden="true" />
      ) : (
        <button
          aria-label={`${branch.collapsed ? "展开" : "折叠"}会话 #${item.id} 的子会话`}
          aria-expanded={!branch.collapsed}
          className="mt-2.5 flex size-5 shrink-0 items-center justify-center rounded text-tertiary hover:bg-hover hover:text-primary"
          onClick={() => actions.toggle(item.id)}
        >
          <Icon name="chevron" className={`size-3 transition-transform ${branch.collapsed ? "" : "rotate-90"}`} />
        </button>
      )}

      {renaming ? (
        <form
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-2"
          onSubmit={(event) => {
            event.preventDefault()
            commitRename()
          }}
        >
          <input
            ref={input}
            autoFocus
            defaultValue={item.title ?? ""}
            maxLength={24}
            aria-label={`重命名会话 #${item.id}`}
            className="pi-field pi-field--rename min-w-0 flex-1"
            onFocus={(event) => event.currentTarget.select()}
            onBlur={() => {
              if (cancelled.current) {
                cancelled.current = false
                return
              }
              commitRename()
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.preventDefault()
              cancelled.current = true
              setRenaming(false)
            }}
          />
        </form>
      ) : (
        <>
          <button
            data-conversation-id={item.id}
            data-depth={depth}
            aria-pressed={active}
            data-tooltip={hintOf(item)}
            className={`flex min-w-0 flex-1 items-start gap-2 py-2 pr-1 text-left ${active ? "text-primary" : "text-secondary hover:text-primary"}`}
            onClick={() => actions.select(item.id)}
          >
            {/* 图标表示「这一条自己是不是分叉」，子会话由左侧箭头表示 */}
            <Icon name={item.parent === undefined ? "message" : "branch"} className="mt-0.5 size-3.5 text-tertiary" />
            <span className="min-w-0 flex-1">
              {/* 标题（第一条用户消息 / 它的摘要）+ 右侧时间节点；完整 id 与分叉来源挂在 title 提示上 */}
              <span className="flex items-baseline gap-2">
                <span className="flex min-w-0 flex-1 items-baseline gap-1">
                  {item.pinned ? <Icon name="pin" className="size-3 shrink-0 self-center text-accent" /> : null}
                  <span className={`min-w-0 flex-1 truncate text-[12px] ${active ? "font-semibold" : "font-medium"}`}>
                    {item.title ?? `会话 #${item.id}`}
                  </span>
                </span>
                {stamp === undefined ? null : (
                  <span className="shrink-0 text-[11px] text-tertiary tabular-nums">{stamp}</span>
                )}
              </span>
              {item.busy || item.queued > 0 ? (
                <span className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-secondary">
                  {item.busy ? <span>忙</span> : null}
                  {item.queued > 0 ? <span>排队 {item.queued}</span> : null}
                </span>
              ) : null}
            </span>
          </button>
          {/* 悬停/键盘聚焦时才出现，平时不占视觉份量；菜单打开时保持可见。 */}
          <button
            data-conversation-menu=""
            aria-label={`会话 #${item.id} 的操作`}
            aria-haspopup="menu"
            aria-expanded={menu !== undefined}
            data-tooltip="删除 / 置顶 / 重命名"
            className={`mt-0.5 mr-1 rounded-md p-1.5 text-secondary hover:bg-hover hover:text-primary focus-visible:opacity-100 ${menu === undefined ? "opacity-0 group-hover:opacity-100" : "bg-hover opacity-100"}`}
            onClick={(event) => {
              if (menu !== undefined) {
                setMenu(undefined)
                return
              }
              setMenu(event.currentTarget.getBoundingClientRect())
            }}
          >
            <Icon name="more" className="size-5" />
          </button>
        </>
      )}

      {confirmAt === undefined ? null : (
        <ConversationDeleteCard
          anchor={confirmAt}
          onCancel={() => setConfirmAt(undefined)}
          onConfirm={() => {
            setConfirmAt(undefined)
            actions.delete(item.id)
          }}
        />
      )}

      {menu === undefined ? null : (
        <ConversationMenu
          anchor={menu}
          pinned={item.pinned}
          deletable={deletable}
          deleteBlockedReason={deleteBlockedReason}
          onClose={() => setMenu(undefined)}
          onDelete={() => {
            setMenu(undefined)
            setConfirmAt(row.current?.getBoundingClientRect())
          }}
          onPin={() => {
            setMenu(undefined)
            actions.pin(item.id, !item.pinned)
          }}
          onRename={() => {
            setMenu(undefined)
            cancelled.current = false
            setRenaming(true)
          }}
        />
      )}
    </div>
  )
}

/** 悬浮提示：标题之外还想知道它是第几号、从哪儿分叉的。 */
function hintOf(item: ConversationSummary): string {
  return [
    `会话 #${item.id}`,
    item.parent === undefined ? undefined : `从会话 #${item.parent.conversationId} 分叉`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ")
}

/** 每层缩进 12px 的固定档位：类名必须是字面量，Tailwind 才扫得到。 */
const INDENT = ["pl-2", "pl-5", "pl-8", "pl-11", "pl-14", "pl-16"] as const
