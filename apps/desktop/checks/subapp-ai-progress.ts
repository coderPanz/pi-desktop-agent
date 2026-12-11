import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { createModelRegistry } from "@pi/core"
import { EntryKind, type ViewSnapshot } from "@pi/shared-types"
import { SubappAiSessionManager } from "../src/main/subapps/ai-session-manager.ts"
import { subappAiProgress } from "../src/main/subapps/ai-progress.ts"

const projected = subappAiProgress({
  conversation: { id: 1 },
  entries: [
    { id: 1, conversationId: 1, kind: EntryKind.user, model: [{ role: "user", content: "private context" }] },
    { id: 2, conversationId: 1, kind: EntryKind.assistant, model: [{ role: "assistant", content: [{ type: "thinking", redacted: true, thinking: "secret" }, { type: "text", text: "visible" }] }] },
  ],
  docs: { "pi.live": { run: { inputs: ["private context"] }, generation: { message: { content: [{ type: "thinking", thinking: "visible thought", thinkingSignature: "signature" }, { type: "thinking", redacted: true, thinking: "secret" }] } } } },
}, 1)
const json = JSON.stringify(projected)
assert.ok(json.includes("visible thought"))
assert.ok(!json.includes("private context") && !json.includes("secret") && !json.includes("signature"))
const large = subappAiProgress({
  conversation: { id: 1 },
  entries: Array.from({ length: 16 }, (_, index) => ({ id: index + 2, conversationId: 1, kind: EntryKind.assistant, model: [{ role: "assistant", content: [{ type: "text", text: "长".repeat(6000) }] }] })),
  docs: { "pi.live": { generation: { message: { content: [{ type: "text", text: "实时".repeat(6000) }] } } } },
}, 1)
assert.ok(Buffer.byteLength(JSON.stringify(large), "utf8") <= 60 * 1024)
assert.ok(JSON.stringify(large.docs).includes("实时"), "超额时仍保留当前生成")

const root = await mkdtemp(path.join(os.tmpdir(), "pi-ai-progress-"))
const requests: string[] = []
const server = createServer((request, response) => {
  let body = ""
  request.setEncoding("utf8")
  request.on("data", chunk => { body += String(chunk) })
  request.on("end", () => {
    requests.push(body)
    const model = (JSON.parse(body) as { model: string }).model
    const send = (event: Record<string, unknown>): void => { if (!response.destroyed) response.write(`event: ${event["type"]}\ndata: ${JSON.stringify(event)}\n\n`) }
    response.writeHead(200, { "content-type": "text/event-stream" })
    send({ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } })
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "streamed" } })
    setTimeout(() => {
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " answer" } })
      send({ type: "content_block_stop", index: 0 })
      send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })
      send({ type: "message_stop" })
      if (!response.destroyed) response.end()
    }, 700)
  })
})
const oldKey = process.env["ANTHROPIC_API_KEY"]
let sessions: SubappAiSessionManager | undefined
try {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  process.env["ANTHROPIC_API_KEY"] = "test-key"
  const models = createModelRegistry({ modelId: "test-default", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, catalog: "tokenplan" })
  sessions = new SubappAiSessionManager({ dataRoot: root, models })
  await sessions.openSession({ installationId: "test", name: "project-one", profile: "analysis" })
  await sessions.openSession({ installationId: "test", name: "project-two", profile: "analysis" })
  const progress: ViewSnapshot[] = []
  const run = async (name: string, prompt: string) => await sessions!.runPrompt({ installationId: "test", name, model: { provider: "gateway", modelId: "test-default" }, prompt, signal: new AbortController().signal, onProgress: value => progress.push(value) })
  const first = await run("project-one", "project-one-private")
  assert.match(first.output, /streamed answer/)
  assert.ok(progress.some(value => JSON.stringify(value.docs).includes("streamed")), "运行时必须推送真实流式内容")
  assert.ok(progress.every(value => !JSON.stringify(value).includes("project-one-private")))
  await run("project-two", "project-two-private")
  assert.ok(!requests[1]!.includes("project-one-private"), "不同项目会话不得共享上下文")
  const controller = new AbortController()
  let requestedStop = false
  await assert.rejects(async () => await sessions!.runPrompt({
    installationId: "test", name: "project-one", model: { provider: "gateway", modelId: "test-default" }, prompt: "cancel-this-run", signal: controller.signal,
    onProgress: value => {
      if (!requestedStop && JSON.stringify(value.docs).includes("streamed")) {
        requestedStop = true
        setTimeout(() => controller.abort(), 0)
      }
    },
  }))
  assert.ok(requestedStop, "收到实时内容后应能取消运行")
  await run("project-one", "after-cancel")
  console.log("✓ SubApp 流式快照、敏感字段过滤、独立会话及取消后恢复通过")
} finally {
  await sessions?.close()
  await new Promise<void>(resolve => server.close(() => resolve()))
  if (oldKey === undefined) delete process.env["ANTHROPIC_API_KEY"]
  else process.env["ANTHROPIC_API_KEY"] = oldKey
  await rm(root, { recursive: true, force: true })
}
