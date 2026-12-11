import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow } from "electron"
import type { IpcChannel, IpcRequest, ViewSnapshot } from "@pi/shared-types"

import { DesktopRuntime } from "../src/main/runtime.ts"

app.on("window-all-closed", () => {})
const waitFor = async (predicate: () => boolean | Promise<boolean>, message: string): Promise<void> => {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(message)
}

async function run(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-timeline-"))
  let requests = 0
  const server = createServer((request, response) => {
    request.resume()
    request.on("end", () => {
      requests += 1
      const first = requests === 1
      const events = [
        { type: "message_start", message: { id: `msg_${requests}`, type: "message", role: "assistant", content: [], model: "test-timeline", stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        ...(first ? [
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "timeline-call", name: "bash", input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "printf timeline-start; sleep 2; printf timeline-finish" }) } },
        ] : [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "操作已经完成。" } },
        ]),
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
    })
  })
  let runtime: DesktopRuntime | undefined
  let window: BrowserWindow | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    process.env["ANTHROPIC_MODEL"] = "test-timeline"
    process.env["ANTHROPIC_API_KEY"] = "test-key"
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    await app.whenReady()
    const options = { dataDir: path.join(root, "data"), publish: () => {}, appVersion: "test", platform: process.platform, versions: { electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome } }
    runtime = await DesktopRuntime.open(options)
    async function invoke<K extends IpcChannel>(channel: K, request: IpcRequest<K>) {
      const result = await runtime!.router.handle(channel, request)
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      return result.value
    }
    const ui = process.env["PI_TIMELINE_UI"]
    const css = process.env["PI_TIMELINE_CSS"]
    assert.ok(ui && css)
    const html = path.join(root, "index.html")
    await writeFile(html, `<!doctype html><link rel="stylesheet" href="${pathToFileURL(css).href}"><div id="root"></div><script src="${pathToFileURL(ui).href}"></script>`)
    window = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
    await window.loadFile(html)
    const web = window.webContents
    await waitFor(async () => await web.executeJavaScript("typeof window.timelineCheck?.setSnapshot === 'function'") as boolean, "测试界面未加载")
    const setSnapshot = async (snapshot: ViewSnapshot): Promise<void> => { await web.executeJavaScript(`window.timelineCheck.setSnapshot(${JSON.stringify(snapshot)})`) }
    const { conversationId } = await invoke("conv.create", {})
    await invoke("conv.submit", { conversationId, text: "运行命令", images: [] })
    let live: ViewSnapshot | undefined
    await waitFor(async () => {
      const current = (await invoke("conv.open", { conversationId })).snapshot
      const tools = current.docs["pi.live"]?.["tools"]
      if (!Array.isArray(tools) || !JSON.stringify(tools).includes("timeline-start")) return false
      live = current
      return true
    }, "没有收到真实工具实时输出")
    assert.ok(live)
    await setSnapshot(live)
    await waitFor(async () => await web.executeJavaScript("document.querySelectorAll('[data-tool-call-id]').length === 1") as boolean, "实时调用未展示")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id] button').textContent.includes('执行中')"), true)
    await web.executeJavaScript("document.querySelector('[data-tool-call-id] button').click()")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id]').textContent.includes('timeline-start')"), true)
    await waitFor(async () => (await invoke("conv.submission", { conversationId }))?.status === "done", "真实工具调用未完成")
    const finished = (await invoke("conv.open", { conversationId })).snapshot
    await setSnapshot(finished)
    await waitFor(async () => await web.executeJavaScript("document.querySelector('[data-tool-call-id]')?.textContent.includes('timeline-finish')") as boolean, "历史结果未接替实时输出")
    assert.equal(await web.executeJavaScript("document.querySelectorAll('[data-tool-call-id]').length"), 1, "同一调用不能重复")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id] button').getAttribute('aria-expanded')"), "true", "实时切换到历史时应保留展开状态")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id] button').textContent.includes('成功')"), true)
    assert.equal(await web.executeJavaScript("document.querySelector('[aria-label=\"会话内容\"]').textContent.includes('操作已经完成。')"), true)
    await runtime.close()
    runtime = await DesktopRuntime.open(options)
    const restored = (await invoke("conv.open", { conversationId })).snapshot
    await setSnapshot({ ...restored, conversation: { id: conversationId + 100 } })
    await setSnapshot(restored)
    await waitFor(async () => await web.executeJavaScript("document.querySelectorAll('[data-tool-call-id]').length === 1") as boolean, "切换会话或重启后未恢复记录")
    await web.executeJavaScript("document.querySelector('[data-tool-call-id] button').click()")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id]').textContent.includes('timeline-finish')"), true)

    const fixture: ViewSnapshot = {
      conversation: { id: 999 }, docs: {}, entries: [
        { id: 1, conversationId: 999, kind: "pi.user", model: [{ role: "user", content: "检查项目" }] },
        { id: 2, conversationId: 999, kind: "pi.assistant", model: [{ role: "assistant", content: [
          { type: "thinking", thinking: "模型提供的思考" }, { type: "thinking", thinking: "不应显示", redacted: true },
          { type: "text", text: "先检查文件。" }, { type: "toolCall", id: "read-1", name: "read", arguments: { path: "README.md" } },
          { type: "toolCall", id: "fail-1", name: "bash", arguments: { command: "exit 3" } },
        ] }] },
        { id: 3, conversationId: 999, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "fail-1", toolName: "bash", content: [{ type: "text", text: "exit code 3" }], isError: true }] },
        { id: 4, conversationId: 999, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "文件内容" }], isError: false }] },
        { id: 5, conversationId: 999, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "检查结束。" }] }] },
      ],
    }
    await setSnapshot(fixture)
    await waitFor(async () => await web.executeJavaScript("document.querySelectorAll('[data-tool-call-id]').length === 2") as boolean, "并行调用未展示")
    assert.deepEqual(await web.executeJavaScript("[...document.querySelectorAll('[data-tool-call-id]')].map(el => el.getAttribute('data-tool-call-id'))"), ["read-1", "fail-1"], "应按调用顺序而不是结果顺序展示")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id=\"fail-1\"] button').getAttribute('aria-expanded')"), "true", "失败应自动展开")
    assert.equal(await web.executeJavaScript("document.body.textContent.includes('不应显示')"), false, "不得展示被隐藏的思考内容")
    await web.executeJavaScript("document.querySelector('[data-tool-call-id=\"read-1\"] button').click()")
    await web.executeJavaScript("[...document.querySelectorAll('[data-tool-call-id=\"read-1\"] button')].find(el => el.textContent === '复制路径').click()")
    assert.deepEqual(await web.executeJavaScript("window.timelineCheck.copied"), ["README.md"])
    if (process.env["PI_TIMELINE_SCREENSHOT"] !== undefined) await writeFile(process.env["PI_TIMELINE_SCREENSHOT"], (await web.capturePage()).toPNG())
    window.show()
    window.focus()
    web.focus()
    await web.executeJavaScript("document.querySelector('[aria-label=\"工具执行过程\"] > summary').focus()")
    assert.equal(await web.executeJavaScript("document.activeElement?.tagName"), "SUMMARY")
    web.sendInputEvent({ type: "keyDown", keyCode: "Enter" })
    web.sendInputEvent({ type: "char", keyCode: "Enter" })
    web.sendInputEvent({ type: "keyUp", keyCode: "Enter" })
    await waitFor(async () => await web.executeJavaScript("!document.querySelector('[aria-label=\"工具执行过程\"]').open") as boolean, "操作组应可通过键盘折叠")
    window.hide()
    await setSnapshot({ ...fixture })
    assert.equal(await web.executeJavaScript("document.querySelector('[aria-label=\"工具执行过程\"]').open"), false, "快照刷新不应重置手动折叠状态")
    const active: ViewSnapshot = {
      conversation: { id: 1000 },
      docs: { "pi.live": { run: { taskId: 1, inputs: [] }, tools: [{ callId: "pending-1", name: "bash", status: "running", output: "部分输出" }], generation: { message: { content: [
        { type: "text", text: "先说一句" }, { type: "thinking", thinking: "后续思考" }, { type: "text", text: "接着说" },
      ] } } } },
      entries: [{ id: 1, conversationId: 1000, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "pending-1", name: "bash", arguments: { command: "sleep 1" } }] }] }],
    }
    await setSnapshot(active)
    await waitFor(async () => await web.executeJavaScript("!!document.querySelector('[data-tool-call-id=\"pending-1\"]')") as boolean, "运行中调用未展示")
    const order = await web.executeJavaScript("[...document.querySelector('[aria-label=\"会话内容\"]').children[0].children].map(el => el.textContent)") as string[]
    assert.ok(order.findIndex(text => text.includes("正在生成")) < order.findIndex(text => text.includes("正在思考")), "流式文本和思考应按模型返回的顺序展示")
    assert.equal(await web.executeJavaScript("document.querySelector('[data-tool-call-id=\"pending-1\"] button').getAttribute('aria-expanded')"), "false")
    const failed: ViewSnapshot = { ...active, docs: {}, entries: [...active.entries, { id: 2, conversationId: 1000, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "pending-1", toolName: "bash", content: [{ type: "text", text: "运行失败" }], isError: true }] }] }
    await setSnapshot(failed)
    await waitFor(async () => await web.executeJavaScript("document.querySelector('[data-tool-call-id=\"pending-1\"] button')?.getAttribute('aria-expanded') === 'true'") as boolean, "运行中失败时应自动展开")
    const cancelled: ViewSnapshot = { ...failed, entries: [failed.entries[0]!, { ...failed.entries[1]!, data: { diagnostics: [{ code: "aborted" }] } }] }
    await setSnapshot(cancelled)
    await waitFor(async () => await web.executeJavaScript("document.querySelector('[data-tool-call-id=\"pending-1\"]').textContent.includes('已取消')") as boolean, "明确取消时应显示已取消")
    const progress: ViewSnapshot = {
      conversation: { id: 1001 }, docs: {}, entries: [
        { id: 1, conversationId: 1001, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "progress-1", name: "report_subapp_progress", arguments: { sourceDirectory: "subapps/example" } }] }] },
        { id: 2, conversationId: 1001, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "progress-1", toolName: "report_subapp_progress", content: [], isError: false, details: { sourceDirectory: "subapps/example", phase: "building", status: "started", description: "正在构建" } }] },
      ],
    }
    await setSnapshot(progress)
    await waitFor(async () => await web.executeJavaScript("!!document.querySelector('[aria-label=\"SubApp 创建进度\"]')") as boolean, "SubApp 创建进度应保持显示")
    assert.equal(await web.executeJavaScript("document.querySelectorAll('[data-tool-call-id]').length"), 0, "进度上报不应重复出现在工具时间线")
    await writeFile(process.env["PI_TIMELINE_DONE"]!, "ok")
    console.log("✓ 对话执行时间线：真实工具实时输出、持久化恢复、排序和折叠交互通过")
  } finally {
    window?.destroy()
    await runtime?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}
void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
