import { useEffect, useRef, type ComponentProps, type ReactNode } from "react"
import { createPortal } from "react-dom"

import { Icon } from "./Icon.tsx"

const WIDTH = 156
const GAP = 6

/** 侧栏操作菜单挂载到 body，避免被可滚动列表裁剪。 */
export function ActionMenu({ anchor, height, label, triggerSelector, align = "start", onClose, children }: {
  readonly anchor: DOMRect
  readonly height: number
  readonly label: string
  readonly triggerSelector: string
  readonly align?: "start" | "end"
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest(triggerSelector) !== null) return
      if (target instanceof Node && (ref.current?.contains(target) ?? false)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
      const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])
      if (items.length === 0) return
      event.preventDefault()
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
      items[next]?.focus()
    }
    const onScroll = (event: Event) => { if (event.target instanceof Node && ref.current?.contains(event.target)) return; onClose() }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown)
    window.addEventListener("scroll", onScroll, true)
    window.addEventListener("resize", onClose)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", onClose)
      if (previous?.isConnected === true && (document.activeElement === document.body || ref.current?.contains(document.activeElement))) previous.focus()
    }
  }, [onClose, triggerSelector])

  const top = anchor.bottom + GAP + height > window.innerHeight ? Math.max(8, anchor.top - height - GAP) : anchor.bottom + GAP
  const left = Math.max(8, Math.min(align === "end" ? anchor.right - WIDTH : anchor.left, window.innerWidth - WIDTH - 8))

  return createPortal(
    <div ref={ref} role="menu" aria-label={label} style={{ top, left, width: WIDTH }} className="fixed z-50 max-h-[min(300px,calc(100vh-16px))] overflow-y-auto rounded-xl border border-divider bg-surface/97 p-1 shadow-control backdrop-blur-xl">
      {children}
    </div>,
    document.body,
  )
}

export function ActionMenuItem(props: {
  readonly icon: ComponentProps<typeof Icon>["name"]
  readonly label: string
  readonly hint: string
  readonly note?: string
  readonly danger?: boolean
  readonly disabled?: boolean
  readonly onClick: () => void
}) {
  return (
    <button
      role="menuitem"
      type="button"
      disabled={props.disabled ?? false}
      data-tooltip={props.hint}
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] ${props.danger === true ? "text-danger" : "text-secondary"} ${props.disabled === true ? "opacity-40" : "hover:bg-hover hover:text-primary"}`}
      onClick={props.onClick}
    >
      <Icon name={props.icon} className="size-3.5" />
      {props.label}
      {props.note === undefined ? null : <span className="ml-auto text-[11px] font-normal text-tertiary">{props.note}</span>}
    </button>
  )
}
