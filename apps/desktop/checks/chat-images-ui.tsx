import { createRoot } from "react-dom/client"
import { useState } from "react"
import { Composer } from "../src/renderer/src/components/Composer.tsx"
import { ModelSettingsDialog } from "../src/renderer/src/components/ModelSettingsDialog.tsx"
import { MessageRow } from "../src/renderer/src/components/MessageRow.tsx"
import { TooltipLayer } from "../src/renderer/src/components/TooltipLayer.tsx"
import type { ChatImage, ModelThinkingLevel, ViewEntry } from "@pi/shared-types"

declare global {
  interface Window {
    imageCheck: { accept: boolean; sent: { text: string; images: readonly ChatImage[] }[]; aborted: number; setRunning?: (value: boolean) => void; setEntries?: (entries: readonly ViewEntry[]) => void }
  }
}
window.imageCheck = { accept: false, sent: [], aborted: 0 }
function Fixture() {
  const [running, setRunning] = useState(false)
  const [modelId, setModelId] = useState("first")
  const [thinkingLevel, setThinkingLevel] = useState<ModelThinkingLevel>("low")
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [entries, setEntries] = useState<readonly ViewEntry[]>([])
  window.imageCheck.setRunning = setRunning
  window.imageCheck.setEntries = setEntries
  return <><TooltipLayer /><div style={{ width: 600 }}>{entries.map(entry => <div key={entry.id} data-entry-id={entry.id}><MessageRow entry={entry} path={undefined} onOpenFile={() => {}} onCopyPath={() => {}} /></div>)}</div><button aria-label="打开测试设置" data-tooltip="测试设置提示" onClick={() => setSettingsOpen(true)}>设置</button>{settingsOpen ? <ModelSettingsDialog view={undefined} disabled={false} onClose={() => setSettingsOpen(false)} onSave={async () => {}} onClearKey={async () => {}} /> : null}<Composer disabled={false} running={running} modelOptions={[
    { id: "first", name: "第一个模型", thinkingLevels: ["low", "high"] },
    { id: "second", name: "第二个模型", thinkingLevels: ["low", "high"] },
  ]} modelId={modelId} thinkingLevel={thinkingLevel} modelDisabled={running} onModelChange={async value => { setModelId(value); return true }} onThinkingChange={async value => { setThinkingLevel(value); return true }} onAbort={() => { window.imageCheck.aborted += 1 }} onSend={async (text, images) => {
    window.imageCheck.sent.push({ text, images })
    return window.imageCheck.accept
  }} /></>
}
createRoot(document.getElementById("root")!).render(<Fixture />)
