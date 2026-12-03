import { useCallback, useEffect, useRef, useState } from "react"
import type { BrowserState } from "@pi/shared-types"

const emptyState: BrowserState = { url: "", title: "", loading: false, canGoBack: false, canGoForward: false }

export function useBrowser(onError: (message: string) => void) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<BrowserState>(emptyState)
  const generation = useRef(0)
  const active = useRef(false)

  useEffect(() => {
    const unsubscribe = window.pi?.browser.onState(value => { if (active.current) setState(value) })
    return () => { active.current = false; generation.current += 1; unsubscribe?.(); void window.pi?.browser.close().catch(() => {}) }
  }, [])

  const show = useCallback((url?: string): void => {
    const bridge = window.pi?.browser
    if (bridge === undefined) { onError("浏览器不可用。"); return }
    const current = ++generation.current
    active.current = true
    void bridge.open(url).then(value => {
      if (current !== generation.current) return
      setState(value)
      setOpen(true)
    }).catch(error => { if (current === generation.current) onError(browserError(error, "无法打开浏览器。")) })
  }, [onError])
  const close = useCallback((): void => {
    generation.current += 1
    active.current = false
    setOpen(false)
    setState(emptyState)
    void window.pi?.browser.close().catch(error => onError(browserError(error, "无法关闭浏览器。")))
  }, [onError])
  const navigate = useCallback((url: string): void => {
    void window.pi?.browser.navigate(url).catch(error => onError(browserError(error, "无法打开网址。")))
  }, [onError])
  const action = useCallback((name: "back" | "forward" | "reload"): void => {
    void window.pi?.browser[name]().catch(error => onError(browserError(error, "浏览器操作失败。")))
  }, [onError])
  const setBounds = useCallback((bounds: { x: number; y: number; width: number; height: number } | null): void => {
    void window.pi?.browser.setBounds(bounds).catch(() => {})
  }, [])
  return { open, state, show, close, navigate, action, setBounds }
}

function browserError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "") || fallback
}
