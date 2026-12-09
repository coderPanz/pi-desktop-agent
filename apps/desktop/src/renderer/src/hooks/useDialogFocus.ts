import { useEffect, useRef } from "react"
import type { RefObject } from "react"

/** 保持模态键盘焦点，关闭时返回打开它的控件。 */
export function useDialogFocus(dialog: RefObject<HTMLElement | null>, initial: RefObject<HTMLElement | null>, onClose: () => void, busy = false): void {
  const current = useRef({ onClose, busy })
  current.current = { onClose, busy }
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = dialog.current
    if (root === null) return
    const focusable = () => Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')).filter(item => item.getClientRects().length > 0)
    ;(initial.current ?? focusable()[0] ?? root).focus()
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!current.current.busy) { event.preventDefault(); event.stopPropagation(); current.current.onClose() }
        return
      }
      if (event.key !== "Tab") return
      const items = focusable()
      if (items.length === 0) { event.preventDefault(); root.focus(); return }
      const index = items.indexOf(document.activeElement as HTMLElement)
      if (event.shiftKey && index <= 0) { event.preventDefault(); items[items.length - 1]?.focus() }
      else if (!event.shiftKey && (index === -1 || index === items.length - 1)) { event.preventDefault(); items[0]?.focus() }
    }
    document.addEventListener("keydown", keydown)
    return () => { document.removeEventListener("keydown", keydown); if (previous?.isConnected === true) previous.focus() }
  }, [dialog, initial])
}
