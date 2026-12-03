import { useEffect, useRef, useState } from "react"
import type { BrowserState } from "@pi/shared-types"

import { Icon } from "./Icon.tsx"

export function BrowserPanel(props: {
  readonly state: BrowserState
  readonly suspended: boolean
  readonly onNavigate: (url: string) => void
  readonly onAction: (action: "back" | "forward" | "reload") => void
  readonly onClose: () => void
  readonly onBounds: (bounds: { x: number; y: number; width: number; height: number } | null) => void
}) {
  const body = useRef<HTMLDivElement>(null)
  const [address, setAddress] = useState(props.state.url)
  const [editing, setEditing] = useState(false)
  useEffect(() => { if (!editing) setAddress(props.state.url) }, [editing, props.state.url])
  const hasUrl = props.state.url !== ""
  useEffect(() => {
    const element = body.current
    if (element === null || props.suspended || !hasUrl) { props.onBounds(null); return }
    const update = (): void => {
      const rect = element.getBoundingClientRect()
      props.onBounds({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    window.addEventListener("resize", update)
    update()
    return () => { observer.disconnect(); window.removeEventListener("resize", update); props.onBounds(null) }
  }, [props.onBounds, hasUrl, props.suspended])

  return (
    <aside aria-label="内置浏览器" className="flex min-h-0 min-w-0 basis-1/2 flex-col border-l border-divider bg-canvas">
      <div className="flex h-14 shrink-0 items-center gap-1 border-b border-divider bg-toolbar px-2">
        <button aria-label="后退" title="后退" disabled={!props.state.canGoBack} onClick={() => props.onAction("back")} className="flex size-8 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-hover"><Icon name="chevron" className="size-4 rotate-180" /></button>
        <button aria-label="前进" title="前进" disabled={!props.state.canGoForward} onClick={() => props.onAction("forward")} className="flex size-8 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-hover"><Icon name="chevron" className="size-4" /></button>
        <button aria-label="刷新" title="刷新" onClick={() => props.onAction("reload")} className="flex size-8 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-hover"><Icon name="refresh" className={`size-3.5 ${props.state.loading ? "animate-spin" : ""}`} /></button>
        <form className="min-w-0 flex-1" onSubmit={event => { event.preventDefault(); props.onNavigate(address); setEditing(false) }}>
          <input aria-label="网址" placeholder="输入网址" value={address} onChange={event => { setEditing(true); setAddress(event.target.value) }} onBlur={() => setEditing(false)} className="h-8 w-full rounded-lg border border-control-border bg-surface px-2.5 text-[12px] text-primary outline-none focus:border-accent" />
        </form>
        <button aria-label="关闭浏览器" title="关闭浏览器" onClick={props.onClose} className="flex size-8 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-hover"><Icon name="close" className="size-3.5" /></button>
      </div>
      {props.state.error === undefined ? null : <p role="alert" className="shrink-0 border-b border-divider bg-danger-soft px-3 py-2 text-[12px] text-danger">{props.state.error}</p>}
      <div ref={body} className="flex min-h-0 flex-1 items-center justify-center text-[13px] text-tertiary">
        {props.state.url === "" ? "输入网址，或点击对话中的链接" : null}
      </div>
    </aside>
  )
}
