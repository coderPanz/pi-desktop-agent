import { EntryKind, entryImages, entryText, imageDataUrl } from "@pi/shared-types"
import type { ChatImage, ViewEntry } from "@pi/shared-types"
import { useRef, useState } from "react"
import { createPortal } from "react-dom"

import { useDialogFocus } from "../hooks/useDialogFocus.ts"
import { AssistantAvatar } from "./AssistantAvatar.tsx"
import { Icon } from "./Icon.tsx"
import { MarkdownText } from "./Markdown.tsx"

/** 条目的类型与内容都来自已提交副本；分隔线只对应真实上下文边界。 */
export function MessageRow({ entry, path, onOpenFile, onCopyPath }: {
  readonly entry: ViewEntry
  /** 这次工具结果对应的文件路径；没有就不提供文件动作。 */
  readonly path: string | undefined
  readonly onOpenFile: (path: string) => void
  readonly onCopyPath: (path: string) => void
}) {
  if (entry.kind === EntryKind.reset || entry.kind === EntryKind.compaction) {
    const handoff = entry.kind === EntryKind.reset ? entryText(entry) : ""
    return (
      <div className="flex items-center gap-4 py-2 text-[11px] text-tertiary">
        <span className="h-px min-w-4 flex-1 bg-divider" />
        <p className="max-w-[80%] text-center">{entry.kind === EntryKind.reset ? "上下文已重置" : "上下文已压缩"}{handoff === "" ? "" : `：${handoff}`}</p>
        <span className="h-px min-w-4 flex-1 bg-divider" />
      </div>
    )
  }

  if (entry.kind === EntryKind.toolResult) {
    const text = entryText(entry)
    return (
      <details className="overflow-hidden rounded-xl border border-divider bg-subtle/45">
        <summary className="flex items-center gap-2.5 px-3.5 py-3 text-[12px] text-secondary hover:bg-hover">
          <Icon name="tool" className="text-tertiary" /><span>工具结果</span>
          <Icon name="chevron" className="pi-disclosure ml-auto size-3 text-tertiary" />
        </summary>
        <div className="border-t border-divider px-4 py-3">
          {path === undefined ? null : (
            <div className="mb-2 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tertiary" data-tooltip={path}>{path}</span>
              <button className="shrink-0 rounded-md border border-control-border bg-surface px-2 py-1 text-[11px] text-secondary hover:bg-subtle hover:text-accent" onClick={() => onCopyPath(path)}>复制路径</button>
              <button className="shrink-0 rounded-md border border-control-border bg-surface px-2 py-1 text-[11px] text-secondary hover:bg-subtle hover:text-accent" onClick={() => onOpenFile(path)}>打开文件</button>
            </div>
          )}
          <pre className="max-h-64 overflow-auto font-mono text-[12px] leading-6 whitespace-pre-wrap text-secondary">{text === "" ? "（没有输出）" : text}</pre>
        </div>
      </details>
    )
  }

  if (entry.kind === EntryKind.user) {
    return <UserMessage entry={entry} />
  }

  return (
    <div className="min-w-0">
      <div className="mb-3 flex items-center gap-2.5 text-[12px] font-semibold text-primary">
        <AssistantAvatar className="size-7" />WorkPi
      </div>
      <MarkdownText text={entryText(entry)} />
    </div>
  )
}

function UserMessage({ entry }: { readonly entry: ViewEntry }) {
  const [preview, setPreview] = useState<number | null>(null)
  const text = entryText(entry)
  const images = entryImages(entry)
  const selected = preview === null ? undefined : images[preview]
  return (
    <div className="flex justify-end">
      <div className="flex max-w-[85%] min-w-0 flex-col items-end gap-2">
        {images.length === 0 ? null : (
          <div className="flex flex-wrap justify-end gap-2">
            {images.map((image, index) => (
              <button key={index} type="button" aria-label={`查看发送的图片 ${index + 1}`} className="size-20 shrink-0 overflow-hidden rounded-xl border border-divider bg-subtle" onClick={() => setPreview(index)}>
                <img src={imageDataUrl(image)} alt={`发送的图片 ${index + 1}`} className="size-full object-cover" />
              </button>
            ))}
          </div>
        )}
        {text === "" ? null : <p className="max-w-full whitespace-pre-wrap break-words rounded-2xl rounded-tr-md border border-accent/5 bg-user px-4 py-3 text-[14px] leading-6 text-primary">{linkify(text)}</p>}
      </div>
      {selected === undefined ? null : <ImagePreview image={selected} onClose={() => setPreview(null)} />}
    </div>
  )
}

function ImagePreview({ image, onClose }: { readonly image: ChatImage; readonly onClose: () => void }) {
  const dialog = useRef<HTMLElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  useDialogFocus(dialog, closeButton, onClose)
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-6" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <section ref={dialog} role="dialog" aria-modal="true" aria-label="图片预览" tabIndex={-1} className="relative flex max-h-full max-w-full items-center justify-center">
        <img src={imageDataUrl(image)} alt="发送图片的原图" className="max-h-[calc(100dvh-48px)] max-w-full rounded-lg object-contain" />
        <button ref={closeButton} type="button" aria-label="关闭图片预览" className="absolute right-2 top-2 rounded-full bg-surface/90 p-2 text-primary shadow-control hover:bg-surface" onClick={onClose}>
          <Icon name="close" />
        </button>
      </section>
    </div>,
    document.body,
  )
}

function linkify(text: string) {
  const parts = text.split(/(https?:\/\/[^\s<>()，。！？、；]+)/g)
  return parts.map((part, index) => /^https?:\/\//.test(part)
    ? <a key={index} href={part} className="text-accent underline underline-offset-2">{part}</a>
    : part)
}
