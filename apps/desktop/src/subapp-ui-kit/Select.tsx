import { useEffect, useId, useRef, useState } from "react"
import type { KeyboardEvent } from "react"
import { PiIcon } from "./pi-icon.tsx"

export type SelectOption = { readonly value: string; readonly label: string; readonly disabled?: boolean }

type SelectProps = {
  readonly label: string
  readonly value: string
  readonly options: readonly SelectOption[]
  readonly onChange: (value: string) => void
  readonly disabled?: boolean
  readonly searchable?: boolean
  readonly compact?: boolean
  readonly className?: string
}

/** 受控选择器：业务只持有值；菜单、搜索和键盘导航由组件处理。 */
export function Select({ label, value, options, onChange, disabled = false, searchable = false, compact = false, className = "" }: SelectProps) {
  const id = useId().replaceAll(":", "")
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(value)
  const [above, setAbove] = useState(false)
  const selected = options.find(option => option.value === value)
  const filtered = options.filter(option => option.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const available = filtered.filter(option => !option.disabled)
  const activeOption = available.find(option => option.value === active) ?? available[0]

  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (root.current !== null && !event.composedPath().includes(root.current)) setOpen(false)
    }
    const onScroll = (event: Event) => {
      if (root.current !== null && event.composedPath().includes(root.current)) return
      setOpen(false)
    }
    document.addEventListener("pointerdown", outside, true)
    window.addEventListener("scroll", onScroll, true)
    window.addEventListener("resize", onScroll)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", onScroll)
    }
  }, [open])

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (open && searchable) search.current?.focus()
  }, [open, searchable])

  const show = () => {
    if (disabled) return
    const rect = trigger.current?.getBoundingClientRect()
    let top = 0
    let bottom = window.innerHeight
    for (let parent = root.current?.parentElement; parent !== null && parent !== undefined; parent = parent.parentElement) {
      const overflow = window.getComputedStyle(parent).overflowY
      if (overflow === "auto" || overflow === "scroll" || overflow === "hidden" || overflow === "clip") {
        const bounds = parent.getBoundingClientRect()
        top = Math.max(top, bounds.top)
        bottom = Math.min(bottom, bounds.bottom)
      }
    }
    setAbove(rect !== undefined && bottom - rect.bottom < 260 && rect.top - top > bottom - rect.bottom)
    setQuery("")
    setActive(value)
    setOpen(true)
  }
  const close = (restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) trigger.current?.focus()
  }
  const choose = (option: SelectOption) => {
    if (option.disabled) return
    if (option.value !== value) onChange(option.value)
    close(true)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); close(true); return }
    if (event.key === "Tab") { setOpen(false); return }
    if (!open && ["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) { event.preventDefault(); show(); return }
    if (!open) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      if (available.length === 0) return
      const currentIndex = available.findIndex(option => option.value === active)
      const next = currentIndex < 0 ? (event.key === "ArrowDown" ? 0 : available.length - 1) : (currentIndex + (event.key === "ArrowDown" ? 1 : -1) + available.length) % available.length
      setActive(available[next]!.value)
      return
    }
    if (event.key === "Enter" && activeOption !== undefined) { event.preventDefault(); choose(activeOption) }
  }

  useEffect(() => {
    if (!open || activeOption === undefined) return
    const scope = root.current?.getRootNode() as Document | ShadowRoot | undefined
    scope?.getElementById(`${id}-option-${options.indexOf(activeOption)}`)?.scrollIntoView({ block: "nearest" })
  }, [open, activeOption, id, options])

  return <div ref={root} className={`pi-select ${className}`} onKeyDown={onKeyDown}>
    <button ref={trigger} type="button" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? `${id}-list` : undefined} aria-activedescendant={!searchable && open && activeOption !== undefined ? `${id}-option-${options.indexOf(activeOption)}` : undefined} disabled={disabled} className={`pi-select-trigger ${compact ? "pi-select-trigger--compact" : ""}`} onClick={() => { if (open) close(false); else show() }}>
      <span className="pi-select-label">{selected?.label ?? "请选择"}</span><PiIcon name="chevron" className="pi-select-icon" />
    </button>
    {open ? <div className={`pi-select-panel ${above ? "pi-select-panel--above" : ""}`}>
      {searchable ? <div className="pi-select-search"><input ref={search} aria-label={`搜索${label}`} aria-controls={`${id}-list`} aria-activedescendant={activeOption === undefined ? undefined : `${id}-option-${options.indexOf(activeOption)}`} role="combobox" aria-expanded="true" aria-autocomplete="list" value={query} placeholder="搜索…" onChange={event => { setQuery(event.target.value); setActive("") }} /></div> : null}
      <div id={`${id}-list`} role="listbox" aria-label={label} className="pi-select-options">
        {filtered.length === 0 ? <p className="pi-select-empty">没有匹配的选项</p> : filtered.map(option => <div id={`${id}-option-${options.indexOf(option)}`} key={option.value} role="option" aria-selected={option.value === value} aria-disabled={option.disabled || undefined} className={`pi-select-option ${option === activeOption ? "is-active" : ""} ${option.disabled ? "is-disabled" : ""}`} onMouseMove={() => { if (!option.disabled) setActive(option.value) }} onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
          <span className="pi-select-label">{option.label}</span>{option.value === value ? <PiIcon name="check" className="pi-select-icon" /> : null}
        </div>)}
      </div>
    </div> : null}
  </div>
}
