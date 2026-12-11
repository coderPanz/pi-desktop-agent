import { useEffect, useRef, useState } from "react"
import type { ModelSettingsView, ModelThinkingLevel } from "@pi/shared-types"
import { Icon } from "./Icon.tsx"
import { Select } from "../../../subapp-ui-kit/Select.tsx"

const LEVEL_LABELS: Record<ModelThinkingLevel, string> = {
  off: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高",
}

export type ModelPickerProps = {
  readonly models: ModelSettingsView["models"]
  readonly modelId: string | undefined
  readonly thinkingLevel: ModelThinkingLevel
  readonly disabled: boolean
  readonly onModelChange: (modelId: string) => Promise<boolean>
  readonly onThinkingChange: (level: ModelThinkingLevel) => Promise<boolean>
  readonly allowThinking?: boolean
}

export function ModelPicker({ models, modelId, thinkingLevel, disabled, onModelChange, onThinkingChange, allowThinking = true }: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const slider = useRef<HTMLInputElement>(null)
  const dragging = useRef(false)
  const saving = useRef(false)
  const model = models.find(item => item.id === modelId)
  const levels = model?.thinkingLevels ?? []
  const levelIndex = Math.max(0, levels.indexOf(thinkingLevel))

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (root.current !== null && !event.composedPath().includes(root.current)) setOpen(false)
    }
    const closeEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false) }
    document.addEventListener("pointerdown", closeOutside)
    document.addEventListener("keydown", closeEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOutside)
      document.removeEventListener("keydown", closeEscape)
    }
  }, [open])

  const chooseLevel = (value: string) => {
    const level = levels[Number(value)]
    if (level === undefined || level === thinkingLevel) return
    if (saving.current) {
      if (slider.current !== null) slider.current.value = String(levelIndex)
      return
    }
    saving.current = true
    setPending(true)
    void onThinkingChange(level).then(saved => {
      if (!saved && slider.current !== null) slider.current.value = String(levelIndex)
    }).finally(() => { saving.current = false; setPending(false) })
  }

  return <div ref={root} className="relative shrink-0">
    {open ? <div className="absolute right-0 bottom-full z-20 mb-3 w-72 max-w-[calc(100vw-3rem)] rounded-xl border border-control-border bg-surface p-4 shadow-control" role="group" aria-label="模型与思考强度">
      <span className="block text-[11px] font-medium text-tertiary">模型</span>
      <Select className="mt-1" label="当前会话模型" searchable value={modelId ?? ""} disabled={disabled || pending || models.length === 0} options={model === undefined ? [{ value: modelId ?? "", label: modelId ?? "未选择模型" }, ...models.map(item => ({ value: item.id, label: item.name }))] : models.map(item => ({ value: item.id, label: item.name }))} onChange={next => {
        if (next === "" || next === modelId) return
        if (saving.current) return
        saving.current = true
        setPending(true)
        void onModelChange(next).finally(() => { saving.current = false; setPending(false) })
      }} />
      {allowThinking ? <><div className="mt-4 flex items-center justify-between text-[11px] text-tertiary">
        <span>思考强度</span><span className="font-medium text-accent">{LEVEL_LABELS[thinkingLevel]}</span>
      </div>
      {levels.length > 0 ? <>
        <input key={`${modelId ?? ""}:${thinkingLevel}`} ref={slider} aria-label="思考强度" aria-valuetext={LEVEL_LABELS[thinkingLevel]} type="range" min={0} max={levels.length - 1} step={1} defaultValue={levelIndex} disabled={disabled || pending || levels.length < 2} className="pi-range mt-3 w-full cursor-pointer disabled:opacity-50" onPointerDown={() => { dragging.current = true }} onPointerUp={event => { dragging.current = false; chooseLevel(event.currentTarget.value) }} onPointerCancel={event => { dragging.current = false; event.currentTarget.value = String(levelIndex) }} onChange={event => { if (!dragging.current) chooseLevel(event.currentTarget.value) }} />
        <div className="mt-1 flex justify-between gap-1 text-[10px] text-tertiary">{levels.map(level => <span key={level}>{LEVEL_LABELS[level]}</span>)}</div>
      </> : <p className="mt-2 text-[11px] text-tertiary">此会话未提供思考强度设置。</p>}</> : null}
    </div> : null}
    <button type="button" aria-label="选择模型与思考强度" aria-expanded={open} disabled={disabled || models.length === 0} onClick={() => setOpen(value => !value)} className={`flex max-w-44 min-w-0 items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] text-secondary hover:bg-hover hover:text-primary disabled:opacity-50 ${open ? "bg-hover text-primary" : ""}`} data-tooltip="选择模型与思考强度">
      <span className="min-w-0 truncate">{model?.name ?? modelId ?? "未配置模型"}</span>{allowThinking ? <span className="shrink-0 text-tertiary">{LEVEL_LABELS[thinkingLevel]}</span> : null}<Icon name="chevron" className="size-3 shrink-0 rotate-90 text-tertiary" />
    </button>
  </div>
}
