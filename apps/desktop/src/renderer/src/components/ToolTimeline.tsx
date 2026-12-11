import { useEffect, useRef, useState } from "react"

import type { TimelineTool } from "../lib/conversationTimeline.ts"
import { Icon } from "./Icon.tsx"
import { MarkdownText } from "./Markdown.tsx"

const STATUS: Record<TimelineTool["status"], string> = {
  pending: "等待中", running: "执行中", success: "成功", failed: "失败", cancelled: "已取消", unknown: "状态未知",
}

function title(tool: TimelineTool): string {
  const args = tool.args
  const path = typeof args?.["path"] === "string" ? args["path"] : undefined
  const command = typeof args?.["command"] === "string" ? args["command"] : undefined
  if ((tool.name === "bash" || tool.name === "powershell") && command !== undefined) return command
  const names: Record<string, string> = {
    read: "读取文件", write: "写入文件", edit: "编辑文件", list_dir: "查看目录",
    glob: "查找文件", grep: "搜索内容", apply_patch: "修改文件", git_commit: "提交更改",
    bash: "执行命令", powershell: "执行命令",
  }
  const label = names[tool.name] ?? tool.name
  return path === undefined ? label : `${label}：${path}`
}

export function ToolTimeline({ tools, onOpenFile, onCopyPath }: {
  readonly tools: readonly TimelineTool[]
  readonly onOpenFile: (path: string) => void
  readonly onCopyPath: (path: string) => void
}) {
  const commands = tools.every(tool => tool.name === "bash" || tool.name === "powershell")
  const active = tools.some(tool => tool.status === "pending" || tool.status === "running")
  return (
    <details open className="group min-w-0" aria-label={commands ? "命令执行过程" : "工具执行过程"}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-md px-1 py-1 text-[13px] text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2">
        <Icon name="tool" className="size-4 text-tertiary" />
        <span>{active ? commands ? "正在执行命令" : "正在使用工具" : commands ? "执行的命令" : "执行的操作"}</span>
        <span className="text-[12px] text-tertiary">{tools.length}</span>
        <Icon name="chevron" className="size-3 text-tertiary transition-transform group-open:rotate-90" />
      </summary>
      <div className="ml-[11px] mt-1 space-y-0.5 border-l border-divider pl-4">
        {tools.map(tool => <ToolTimelineRow key={tool.id} tool={tool} onOpenFile={onOpenFile} onCopyPath={onCopyPath} />)}
      </div>
    </details>
  )
}

function ToolTimelineRow({ tool, onOpenFile, onCopyPath }: {
  readonly tool: TimelineTool
  readonly onOpenFile: (path: string) => void
  readonly onCopyPath: (path: string) => void
}) {
  const [open, setOpen] = useState(tool.status === "failed")
  const previousStatus = useRef(tool.status)
  useEffect(() => {
    if (tool.status === "failed" && previousStatus.current !== "failed") setOpen(true)
    previousStatus.current = tool.status
  }, [tool.status])
  const path = typeof tool.args?.["path"] === "string" && tool.args["path"].trim() !== "" ? tool.args["path"] : undefined
  const command = (tool.name === "bash" || tool.name === "powershell") && typeof tool.args?.["command"] === "string" ? tool.args["command"] : undefined
  const dropped = tool.droppedBytes !== undefined || tool.droppedLines !== undefined
  return (
    <div className="min-w-0" data-tool-call-id={tool.id}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-1 py-1.5 text-left text-[13px] text-secondary hover:bg-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2">
        <Icon name="tool" className="size-3.5 text-tertiary" />
        <span className={`min-w-0 flex-1 truncate ${command === undefined ? "" : "font-mono text-[12px]"}`} title={title(tool)}>{title(tool)}</span>
        <span className="shrink-0 text-[11px] text-tertiary">{STATUS[tool.status]}</span>
        <Icon name="chevron" className={`size-3 text-tertiary transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open ? <div className="my-1.5 min-w-0 overflow-hidden rounded-lg border border-divider bg-subtle/60 px-3.5 py-3 text-[12px] text-secondary">
        <div className="flex items-center gap-2 text-[11px] font-medium text-tertiary">
          <span>{command === undefined ? tool.name : tool.name === "powershell" ? "PowerShell" : "Shell"}</span>
          <span className="ml-auto">{STATUS[tool.status]}</span>
        </div>
        {command === undefined ? null : <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono leading-5 text-primary">$ {command}</pre>}
        {command !== undefined || tool.args === undefined ? null : <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono leading-5 text-tertiary">{JSON.stringify(tool.args, null, 2)}</pre>}
        {path === undefined ? null : <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => onCopyPath(path)} className="rounded px-1.5 py-1 text-[11px] hover:bg-hover hover:text-primary">复制路径</button>
          <button type="button" onClick={() => onOpenFile(path)} className="rounded px-1.5 py-1 text-[11px] hover:bg-hover hover:text-primary">打开文件</button>
        </div>}
        <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono leading-5">{tool.output === "" ? tool.status === "running" || tool.status === "pending" ? "等待输出…" : "（没有输出）" : tool.output}</pre>
        {dropped ? <p className="mt-2 text-[11px] text-tertiary">实时输出已截断：省略 {tool.droppedLines ?? 0} 行 / {tool.droppedBytes ?? 0} 字节</p> : null}
      </div> : null}
    </div>
  )
}

export function ThinkingDisclosure({ text, live }: { readonly text: string; readonly live: boolean }) {
  return <details className="group min-w-0">
    <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-md px-1 py-1 text-[13px] text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2">
      <Icon name="thinking" className="size-4 text-tertiary" />
      <span>{live ? "正在思考" : "模型返回的思考内容"}</span>
      <Icon name="chevron" className="size-3 text-tertiary transition-transform group-open:rotate-90" />
    </summary>
    <div className="ml-[11px] mt-1 max-h-72 overflow-auto border-l border-divider py-1 pl-4 opacity-75"><MarkdownText text={text} /></div>
  </details>
}
