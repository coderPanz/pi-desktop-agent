import { EntryKind, messageContentText } from "@pi/shared-types"
import type { JsonObject, ViewEntry, ViewSnapshot } from "@pi/shared-types"

import type { ToolSlot } from "../docs.ts"

export type TimelineTool = {
  readonly id: string
  readonly name: string
  readonly args: JsonObject | undefined
  readonly status: "pending" | "running" | "success" | "failed" | "cancelled" | "unknown"
  readonly output: string
  readonly droppedBytes: number | undefined
  readonly droppedLines: number | undefined
}

export type TimelineItem =
  | { readonly kind: "entry"; readonly key: string; readonly entry: ViewEntry }
  | { readonly kind: "text"; readonly key: string; readonly text: string }
  | { readonly kind: "thinking"; readonly key: string; readonly text: string; readonly live: boolean }
  | { readonly kind: "tools"; readonly key: string; readonly tools: TimelineTool[] }

type ObjectValue = Record<string, unknown>
type ToolResult = { readonly message: ObjectValue; readonly entry: ViewEntry }
const object = (value: unknown): ObjectValue | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as ObjectValue : undefined
const string = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined

/** Rebuild the ordered transcript from durable entries and merge the current tool round by call ID. */
export function conversationTimeline(snapshot: ViewSnapshot | undefined, slots: readonly ToolSlot[], hiddenEntries: ReadonlySet<number>, hiddenCalls: ReadonlySet<string>): TimelineItem[] {
  if (snapshot === undefined) return []
  const results = new Map<string, ToolResult>()
  const calls = new Set<string>()
  const live = new Map(slots.map(slot => [slot.callId, slot]))
  for (const entry of snapshot.entries) {
    for (const value of entry.model ?? []) {
      const message = object(value)
      if (message?.["role"] === "assistant" && Array.isArray(message["content"])) {
        for (const value of message["content"]) {
          const block = object(value)
          const id = string(block?.["id"])
          if (block?.["type"] === "toolCall" && id !== undefined) calls.add(id)
        }
      }
      if (entry.kind === EntryKind.toolResult && message?.["role"] === "toolResult") {
        const id = string(message["toolCallId"])
        if (id !== undefined) results.set(id, { message, entry })
      }
    }
  }
  const items: TimelineItem[] = []
  const used = new Set<string>()
  function addTool(id: string, name: string, args: JsonObject | undefined): void {
    if (used.has(id) || hiddenCalls.has(id)) return
    used.add(id)
    const result = results.get(id)
    const slot = live.get(id)
    const error = result?.message["isError"]
    const diagnostics = object(result?.entry.data)?.["diagnostics"]
    const cancelled = Array.isArray(diagnostics) && diagnostics.some(value => object(value)?.["code"] === "aborted")
    const status: TimelineTool["status"] = result !== undefined && typeof error === "boolean"
      ? error ? cancelled ? "cancelled" : "failed" : "success"
      : slot?.status === "pending" || slot?.status === "running" ? slot.status : "unknown"
    const tool: TimelineTool = {
      id, name, args, status,
      output: result === undefined ? slot?.output ?? "" : messageContentText(result.message),
      droppedBytes: slot?.droppedBytes, droppedLines: slot?.droppedLines,
    }
    const previous = items.at(-1)
    if (previous?.kind === "tools") previous.tools.push(tool)
    else items.push({ kind: "tools", key: `tools-${id}`, tools: [tool] })
  }

  for (const entry of snapshot.entries) {
    if (hiddenEntries.has(entry.id)) continue
    if (entry.kind === EntryKind.user || entry.kind === EntryKind.reset || entry.kind === EntryKind.compaction) {
      items.push({ kind: "entry", key: `entry-${entry.id}`, entry })
      continue
    }
    if (entry.kind === EntryKind.assistant) {
      for (const [messageIndex, value] of (entry.model ?? []).entries()) {
        const message = object(value)
        if (message?.["role"] !== "assistant") continue
        const content = message["content"]
        if (typeof content === "string" && content.trim() !== "") items.push({ kind: "text", key: `text-${entry.id}-${messageIndex}`, text: content })
        if (!Array.isArray(content)) continue
        for (const [blockIndex, value] of content.entries()) {
          const block = object(value)
          const key = `${entry.id}-${messageIndex}-${blockIndex}`
          if (block?.["type"] === "text" && typeof block["text"] === "string" && block["text"].trim() !== "") items.push({ kind: "text", key: `text-${key}`, text: block["text"] })
          if (block?.["type"] === "thinking" && block["redacted"] !== true && typeof block["thinking"] === "string" && block["thinking"].trim() !== "") items.push({ kind: "thinking", key: `thinking-${key}`, text: block["thinking"], live: false })
          if (block?.["type"] === "toolCall") {
            const id = string(block["id"])
            const name = string(block["name"])
            if (id !== undefined && name !== undefined) addTool(id, name, object(block["arguments"]) as JsonObject | undefined)
          }
        }
      }
      continue
    }
    if (entry.kind === EntryKind.toolResult) {
      for (const [index, value] of (entry.model ?? []).entries()) {
        const message = object(value)
        if (message?.["role"] !== "toolResult") continue
        const id = string(message["toolCallId"])
        if (id !== undefined && calls.has(id)) continue
        const resultId = id ?? `orphan-${entry.id}-${index}`
        results.set(resultId, { message, entry })
        addTool(resultId, string(message["toolName"]) ?? "工具", undefined)
      }
    }
  }
  for (const slot of slots) addTool(slot.callId, slot.name, undefined)
  return items
}

/** Keep the provider's block order; redacted thinking and signatures must never be shown. */
export function liveAssistantBlocks(snapshot: ViewSnapshot | undefined): { readonly index: number; readonly kind: "thinking" | "text"; readonly text: string }[] {
  const generation = object(snapshot?.docs["pi.live"]?.["generation"])
  const message = object(generation?.["message"])
  const content = message?.["content"]
  if (typeof content === "string" && content !== "") return [{ index: 0, kind: "text", text: content }]
  if (!Array.isArray(content)) return []
  return content.flatMap<{ readonly index: number; readonly kind: "thinking" | "text"; readonly text: string }>((value, index) => {
    const block = object(value)
    if (block?.["type"] === "thinking" && block["redacted"] !== true && typeof block["thinking"] === "string" && block["thinking"].trim() !== "") return [{ index, kind: "thinking" as const, text: block["thinking"] }]
    if (block?.["type"] === "text" && typeof block["text"] === "string" && block["text"] !== "") return [{ index, kind: "text" as const, text: block["text"] }]
    return []
  })
}
