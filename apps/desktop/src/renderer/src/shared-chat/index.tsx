import { createRoot, type Root } from "react-dom/client"
import { EntryKind, type ModelSettingsView, type ViewSnapshot } from "@pi/shared-types"

import { Composer } from "../components/Composer.tsx"
import { MessageList } from "../components/MessageList.tsx"
import { ChatDrafts } from "../lib/chatDrafts.ts"
import { toolSlots } from "../docs.ts"
import "../styles/globals.css"
import "./shared-chat.css"

/** 可跨版本保留的展示契约；回调属于子应用，不携带宿主权限。 */
export type SharedChatState = {
  readonly conversationKey: string
  readonly messages: readonly { readonly id: string; readonly role: "user" | "assistant"; readonly content: string }[]
  readonly running: boolean
  readonly progress?: ViewSnapshot
  readonly disabled: boolean
  readonly models: readonly { readonly id: string; readonly name: string }[]
  readonly modelId: string
  readonly mode: string
  readonly modes: readonly { readonly id: string; readonly label: string; readonly hint?: string }[]
  readonly onModeChange: (mode: string) => void
  readonly onModelChange: (model: string) => void
  readonly onSend: (text: string) => Promise<boolean>
  readonly onAbort?: () => void
}

const NO_CHANGES = { summary: undefined, loadDiff: async () => undefined, round: 0, rounds: 0, setRound: () => {} }
const NOOP = () => {}

function SharedChat({ state, drafts, ids }: { readonly state: SharedChatState; readonly drafts: ChatDrafts; readonly ids: Map<string, number> }) {
  const conversationId = ids.get(state.conversationKey) ?? ids.size + 1
  ids.set(state.conversationKey, conversationId)
  const snapshot: ViewSnapshot = {
    conversation: { id: conversationId },
    entries: [...state.messages.map((message, index) => ({
      id: index + 1,
      conversationId,
      kind: message.role === "user" ? EntryKind.user : EntryKind.assistant,
      model: [{ role: message.role, content: [{ type: "text", text: message.content }] }],
    })), ...(state.progress?.entries ?? []).map((entry, index) => ({ ...entry, id: state.messages.length + index + 1, conversationId }))],
    docs: state.progress?.docs ?? {},
  }
  const modelOptions: ModelSettingsView["models"] = state.models.map(model => ({ ...model, thinkingLevels: [] }))
  return <div className="pi-embedded-chat">
    <MessageList snapshot={snapshot} running={state.running} tools={toolSlots(snapshot)} queued={[]} installations={undefined} installCandidateId={null} onOpenFile={NOOP} onCopyPath={NOOP} onEdited={NOOP} onRevert={async () => false} changes={NO_CHANGES} touchedPaths={[]} />
    <Composer conversationId={conversationId} drafts={drafts} disabled={state.disabled} running={state.running} modelOptions={modelOptions} modelId={state.modelId || undefined} thinkingLevel="off" modelDisabled={state.disabled} onModelChange={async id => { state.onModelChange(id); return true }} onThinkingChange={async () => false} onSend={async text => await state.onSend(text)} onAbort={state.onAbort ?? NOOP} allowImages={false} allowAbort={state.onAbort !== undefined} allowThinking={false} maxLength={4000} placeholder="告诉工作台你想做什么…" controls={<div className="pi-embedded-modes" role="group" aria-label="工作台模式">{state.modes.map(mode => <button key={mode.id} type="button" title={mode.hint} aria-pressed={mode.id === state.mode} disabled={state.running || state.disabled} className={mode.id === state.mode ? "is-active" : ""} onClick={() => state.onModeChange(mode.id)}>{mode.label}</button>)}</div>} />
  </div>
}

/** 主应用组件在子应用中独立渲染，组件本身不调用 SDK 或主会话。 */
class PiSharedChat extends HTMLElement {
  private chatRoot: Root | undefined
  private readonly container: HTMLDivElement
  private readonly drafts = new ChatDrafts()
  private readonly ids = new Map<string, number>()
  private value: SharedChatState | undefined

  constructor() {
    super()
    const shadow = this.attachShadow({ mode: "open" })
    const style = document.createElement("link")
    style.rel = "stylesheet"
    style.href = "/__pi_host/chat/v1/chat.css"
    shadow.append(style)
    this.container = document.createElement("div")
    this.container.className = "pi-embedded-root"
    shadow.append(this.container)
  }

  set state(value: SharedChatState) { this.value = value; this.renderChat() }
  connectedCallback() { this.chatRoot ??= createRoot(this.container); this.renderChat() }
  disconnectedCallback() {
    queueMicrotask(() => {
      if (!this.isConnected) { this.chatRoot?.unmount(); this.chatRoot = undefined }
    })
  }
  private renderChat() {
    if (this.value !== undefined) this.chatRoot?.render(<SharedChat state={this.value} drafts={this.drafts} ids={this.ids} />)
  }
}

if (!customElements.get("pi-shared-chat")) customElements.define("pi-shared-chat", PiSharedChat)
