import { useEffect, useState } from "react"
import { createPortal } from "react-dom"

type Tooltip = { text: string; left: number; top: number; above: boolean }

/** 为显式标注的主窗口控件提供统一提示；不改变业务控件的点击或键盘行为。 */
export function TooltipLayer() {
  const [tooltip, setTooltip] = useState<Tooltip | undefined>()
  useEffect(() => {
    let anchor: HTMLElement | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let previousDescription: string | null = null
    const hide = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (anchor !== null) {
        if (previousDescription === null) anchor.removeAttribute("aria-describedby")
        else anchor.setAttribute("aria-describedby", previousDescription)
      }
      anchor = null; previousDescription = null; setTooltip(undefined)
    }
    const show = (element: HTMLElement, delay: number) => {
      if (element === anchor) return
      hide()
      const text = element.dataset["tooltip"]?.trim()
      if (!text) return
      anchor = element; previousDescription = element.getAttribute("aria-describedby")
      timer = setTimeout(() => {
        if (anchor !== element || !element.isConnected) return
        const rect = element.getBoundingClientRect()
        const above = rect.bottom + 64 > window.innerHeight
        element.setAttribute("aria-describedby", [previousDescription, "pi-tooltip"].filter(Boolean).join(" "))
        setTooltip({ text, left: Math.max(8, Math.min(rect.left, window.innerWidth - 308)), top: above ? Math.max(8, rect.top - 6) : rect.bottom + 6, above })
      }, delay)
    }
    const target = (value: EventTarget | null) => value instanceof Element ? value.closest<HTMLElement>("[data-tooltip]") : null
    const over = (event: PointerEvent) => { const element = target(event.target); if (element !== null) show(element, 500) }
    const out = (event: PointerEvent) => { if (anchor !== null && target(event.relatedTarget) !== anchor) hide() }
    const focus = (event: FocusEvent) => { const element = target(event.target); if (element !== null) show(element, 0) }
    const blur = () => hide()
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") hide() }
    document.addEventListener("pointerover", over)
    document.addEventListener("pointerout", out)
    document.addEventListener("focusin", focus)
    document.addEventListener("focusout", blur)
    document.addEventListener("pointerdown", hide, true)
    document.addEventListener("keydown", key)
    window.addEventListener("scroll", hide, true)
    window.addEventListener("resize", hide)
    return () => {
      hide()
      document.removeEventListener("pointerover", over); document.removeEventListener("pointerout", out)
      document.removeEventListener("focusin", focus); document.removeEventListener("focusout", blur)
      document.removeEventListener("pointerdown", hide, true); document.removeEventListener("keydown", key)
      window.removeEventListener("scroll", hide, true); window.removeEventListener("resize", hide)
    }
  }, [])
  return tooltip === undefined ? null : createPortal(<div id="pi-tooltip" role="tooltip" className="pi-tooltip" style={{ left: tooltip.left, top: tooltip.top, transform: tooltip.above ? "translateY(-100%)" : undefined }}>{tooltip.text}</div>, document.body)
}
