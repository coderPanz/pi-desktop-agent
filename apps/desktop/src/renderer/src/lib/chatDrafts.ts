import type { ChatImage, ConversationId } from "@pi/shared-types"

export type ImageRead = { readonly image: ChatImage } | { readonly error: string }
export type DraftImage = { readonly id: string; readonly size: number; readonly result: Promise<ImageRead>; readonly preview?: ChatImage; readonly error?: string }
export type ChatDraft = { readonly text: string; readonly images: readonly DraftImage[]; readonly imageError?: string; readonly sending: boolean }

const EMPTY: ChatDraft = { text: "", images: [], sending: false }
const hasContent = (draft: ChatDraft): boolean => draft.text !== "" || draft.images.length > 0 || draft.sending

/** 草稿属于会话，而不是随页面切换卸载的输入组件。 */
export class ChatDrafts {
  private readonly drafts = new Map<ConversationId, ChatDraft>()
  private readonly listeners = new Set<() => void>()
  private readonly presenceListeners = new Set<() => void>()
  private presenceVersion = 0

  readonly get = (id: ConversationId | undefined): ChatDraft => id === undefined ? EMPTY : this.drafts.get(id) ?? EMPTY
  readonly hasContent = (id: ConversationId): boolean => hasContent(this.get(id))
  readonly getPresenceVersion = (): number => this.presenceVersion
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  readonly subscribePresence = (listener: () => void): (() => void) => { this.presenceListeners.add(listener); return () => { this.presenceListeners.delete(listener) } }

  update(id: ConversationId | undefined, change: (current: ChatDraft) => ChatDraft, existingOnly = false): void {
    if (id === undefined || (existingOnly && !this.drafts.has(id))) return
    const previous = this.get(id)
    const next = change(previous)
    if (next === previous) return
    if (!hasContent(next) && next.imageError === undefined) this.drafts.delete(id)
    else this.drafts.set(id, next)
    for (const listener of this.listeners) listener()
    if (hasContent(previous) !== hasContent(next)) {
      this.presenceVersion += 1
      for (const listener of this.presenceListeners) listener()
    }
  }

  delete(id: ConversationId): void {
    const previous = this.drafts.get(id)
    if (previous === undefined) return
    this.drafts.delete(id)
    for (const listener of this.listeners) listener()
    if (hasContent(previous)) {
      this.presenceVersion += 1
      for (const listener of this.presenceListeners) listener()
    }
  }
}
