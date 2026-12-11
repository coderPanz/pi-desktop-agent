import { createRoot } from "react-dom/client"
import { useEffect, useState } from "react"
import { Composer } from "../src/renderer/src/components/Composer.tsx"
import { ModelSettingsDialog } from "../src/renderer/src/components/ModelSettingsDialog.tsx"
import { MessageRow } from "../src/renderer/src/components/MessageRow.tsx"
import { TooltipLayer } from "../src/renderer/src/components/TooltipLayer.tsx"
import { ChatDrafts } from "../src/renderer/src/lib/chatDrafts.ts"
import { useConversationNavigation } from "../src/renderer/src/hooks/useConversationNavigation.ts"
import type { HostHandle } from "../src/renderer/src/hooks/useHost.ts"
import type { ChatImage, ConversationSummary, ModelThinkingLevel, ViewEntry } from "@pi/shared-types"

declare global {
  interface Window {
    imageCheck: { accept: boolean; sent: { text: string; images: readonly ChatImage[] }[]; aborted: number; setRunning?: (value: boolean) => void; setEntries?: (entries: readonly ViewEntry[]) => void; setDraftMode?: (value: boolean) => void }
    draftCheck: { deleted: number[]; sent: { conversationId: number | undefined; text: string; images: readonly ChatImage[] }[]; pauseDelete: boolean; resolveDelete?: () => void; resolveSend?: (accepted: boolean) => void }
  }
}
window.imageCheck = { accept: false, sent: [], aborted: 0 }
function Fixture() {
  const [running, setRunning] = useState(false)
  const [modelId, setModelId] = useState("first")
  const [thinkingLevel, setThinkingLevel] = useState<ModelThinkingLevel>("low")
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [entries, setEntries] = useState<readonly ViewEntry[]>([])
  const [drafts] = useState(() => new ChatDrafts())
  const [draftMode, setDraftMode] = useState(false)
  window.imageCheck.setRunning = setRunning
  window.imageCheck.setEntries = setEntries
  window.imageCheck.setDraftMode = setDraftMode
  if (draftMode) return <DraftFixture />
  return <><TooltipLayer /><div style={{ width: 600 }}>{entries.map(entry => <div key={entry.id} data-entry-id={entry.id}><MessageRow entry={entry} path={undefined} onOpenFile={() => {}} onCopyPath={() => {}} /></div>)}</div><button aria-label="打开测试设置" data-tooltip="测试设置提示" onClick={() => setSettingsOpen(true)}>设置</button>{settingsOpen ? <ModelSettingsDialog view={undefined} disabled={false} onClose={() => setSettingsOpen(false)} onSave={async () => {}} onClearKey={async () => {}} /> : null}<Composer conversationId={1} drafts={drafts} disabled={false} running={running} modelOptions={[
    { id: "first", name: "第一个模型", thinkingLevels: ["low", "high"] },
    { id: "second", name: "第二个模型", thinkingLevels: ["low", "high"] },
  ]} modelId={modelId} thinkingLevel={thinkingLevel} modelDisabled={running} onModelChange={async value => { setModelId(value); return true }} onThinkingChange={async value => { setThinkingLevel(value); return true }} onAbort={() => { window.imageCheck.aborted += 1 }} onSend={async (text, images) => {
    window.imageCheck.sent.push({ text, images })
    return window.imageCheck.accept
  }} /></>
}

function DraftFixture() {
  const [drafts] = useState(() => new ChatDrafts())
  const [workshop, setWorkshop] = useState(false)
  const [conversations, setConversations] = useState<readonly ConversationSummary[]>([1, 2, 3, 4].map(id => ({ id, parent: undefined, busy: false, queued: 0, title: id % 2 === 0 ? undefined : `对话${id}`, pinned: false, updatedAt: undefined })))
  useEffect(() => {
    window.draftCheck = { deleted: [], sent: [], pauseDelete: false }
    Object.defineProperty(window, "pi", { configurable: true, value: { invoke: async (channel: string, request: { conversationId: number }) => {
      if (channel === "conv.delete") {
        if (window.draftCheck.pauseDelete) await new Promise<void>(resolve => { window.draftCheck.resolveDelete = resolve })
        window.draftCheck.deleted.push(request.conversationId)
        setConversations(current => current.filter(item => item.id !== request.conversationId))
        return { ok: true, value: {} }
      }
      throw new Error(`unexpected request ${channel}`)
    } } })
  }, [])
  const host = { loaded: true, info: { rootConversationId: 1 }, conversations, refresh: async () => {} } as unknown as HostHandle
  const run = async (_label: string, action: () => Promise<void>) => { await action(); return true }
  const { selected, select, remove, recent } = useConversationNavigation(host, run, () => setWorkshop(false), drafts)
  return <>
    <div aria-label="当前会话">{selected}</div>
    <div aria-label="最近会话">{recent.map(item => item.id).join(",")}</div>
    {conversations.map(item => <button key={item.id} onClick={() => select(item.id)}>切换会话 {item.id}</button>)}
    <button onClick={() => setWorkshop(true)}>打开工坊</button>
    <button onClick={() => setWorkshop(false)}>返回会话</button>
    <button onClick={() => { if (selected !== undefined) remove(selected) }}>删除当前会话</button>
    {workshop ? <p>工坊</p> : <Composer key={selected} conversationId={selected} drafts={drafts} disabled={selected === undefined} running={false} modelOptions={[]} modelId={undefined} thinkingLevel="off" modelDisabled onModelChange={async () => false} onThinkingChange={async () => false} onAbort={() => {}} onSend={async (text, images) => {
      window.draftCheck.sent.push({ conversationId: selected, text, images })
      return await new Promise<boolean>(resolve => { window.draftCheck.resolveSend = resolve })
    }} />}
  </>
}
createRoot(document.getElementById("root")!).render(<Fixture />)
