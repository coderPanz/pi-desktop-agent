import { EntryKind, messageContentText, type JsonObject, type ViewSnapshot } from "@pi/shared-types"

const object = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown, max: number): string => typeof value === "string" ? value.slice(0, max) : ""

/** 只投影本次运行的可展示内容，不传入项目提示词、模型签名或旧会话历史。 */
export function subappAiProgress(snapshot: ViewSnapshot, afterEntry: number): ViewSnapshot {
  const entries = snapshot.entries.filter(entry => entry.id > afterEntry && (entry.kind === EntryKind.assistant || entry.kind === EntryKind.toolResult)).slice(-16).map(entry => ({
    id: entry.id,
    conversationId: entry.conversationId,
    kind: entry.kind,
    model: (entry.model ?? []).flatMap(raw => {
      const message = object(raw)
      if (message?.["role"] === "toolResult") return [{ role: "toolResult", toolCallId: text(message["toolCallId"], 128), toolName: text(message["toolName"], 128), isError: message["isError"] === true, content: [{ type: "text", text: messageContentText(message).slice(0, 2000) }] }]
      if (message?.["role"] !== "assistant") return []
      return [{ role: "assistant", content: blocks(message["content"]) }]
    }),
  }))
  const live = snapshot.docs["pi.live"]
  const generation = object(live?.["generation"])
  const message = object(generation?.["message"])
  const tools = Array.isArray(live?.["tools"]) ? live["tools"].slice(-16).flatMap(raw => {
    const item = object(raw)
    const status = item?.["status"]
    if (item === undefined || typeof item["callId"] !== "string" || typeof item["name"] !== "string" || (status !== "pending" && status !== "running" && status !== "done")) return []
    return [{ callId: text(item["callId"], 128), name: text(item["name"], 128), status, output: text(item["output"], 1000), isError: item["isError"] === true }]
  }) : []
  const projected: JsonObject = { tools }
  if (message !== undefined) projected["generation"] = { message: { role: "assistant", content: blocks(message["content"]) } }
  const result: ViewSnapshot = { conversation: { id: snapshot.conversation.id }, entries, docs: { "pi.live": projected } }
  // 单帧遵守 SDK 64 KiB 限额，优先保留当前生成和最近的工具结果。
  const tooLarge = (): boolean => Buffer.byteLength(JSON.stringify(result), "utf8") > 60 * 1024
  while (entries.length > 0 && tooLarge()) entries.shift()
  while (tools.length > 0 && tooLarge()) tools.shift()
  if (tooLarge() && message !== undefined) {
    const limited = blocks(message["content"]).slice(-2).map(block => ({
      ...block,
      ...(typeof block["text"] === "string" ? { text: block["text"].slice(0, 3000) } : {}),
      ...(typeof block["thinking"] === "string" ? { thinking: block["thinking"].slice(0, 3000) } : {}),
    }))
    projected["generation"] = { message: { role: "assistant", content: limited } }
  }
  return result
}

function blocks(content: unknown): JsonObject[] {
  if (typeof content === "string") return [{ type: "text", text: content.slice(0, 6000) }]
  if (!Array.isArray(content)) return []
  return content.slice(-12).flatMap<JsonObject>(raw => {
    const block = object(raw)
    if (block?.["type"] === "text") return [{ type: "text", text: text(block["text"], 6000) }]
    if (block?.["type"] === "thinking" && block["redacted"] !== true) return [{ type: "thinking", thinking: text(block["thinking"], 3000) }]
    if (block?.["type"] === "toolCall") return [{ type: "toolCall", id: text(block["id"], 128), name: text(block["name"], 128) }]
    return []
  })
}
