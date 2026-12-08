import { EntryKind, entryImages, entryText, imageDataUrl } from "@pi/shared-types"
import type { ViewEntry } from "@pi/shared-types"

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
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tertiary" title={path}>{path}</span>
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
    const text = entryText(entry)
    const images = entryImages(entry)
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-tr-md border border-accent/5 bg-user px-4 py-3 text-[14px] leading-6 text-primary">
          {images.length === 0 ? null : <div className="flex flex-wrap gap-2">{images.map((image, index) => <img key={index} src={imageDataUrl(image)} alt={`发送的图片 ${index + 1}`} className="max-h-60 max-w-full rounded-lg object-contain" />)}</div>}
          {text === "" ? null : <p className={`${images.length === 0 ? "" : "mt-2 "}whitespace-pre-wrap break-words`}>{linkify(text)}</p>}
        </div>
      </div>
    )
  }

  return (
    <div className="min-w-0">
      <div className="mb-3 flex items-center gap-2.5 text-[12px] font-semibold text-primary">
        <AssistantAvatar className="size-7 rounded-lg" />WorkPi
      </div>
      <MarkdownText text={entryText(entry)} />
    </div>
  )
}

function linkify(text: string) {
  const parts = text.split(/(https?:\/\/[^\s<>()，。！？、；]+)/g)
  return parts.map((part, index) => /^https?:\/\//.test(part)
    ? <a key={index} href={part} className="text-accent underline underline-offset-2">{part}</a>
    : part)
}
