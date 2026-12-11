import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { app, BrowserWindow, WebContentsView } from "electron"
import { createModelRegistry } from "@pi/core"
import { registerSubappScheme } from "../src/main/subapps/electron-runtime-adapter.ts"
import { SubappPlatform } from "../src/main/subapps/platform.ts"

registerSubappScheme()
app.on("window-all-closed", () => {})

async function run(): Promise<void> {
  const fixture = process.env["PI_WORKBENCH_SOURCE"]
  if (fixture === undefined) throw new Error("请设置 PI_WORKBENCH_SOURCE 指向 AI 研发工作台源码。")
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-workbench-chat-"))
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
      send({ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "实时片段" } })
      setTimeout(() => {
        send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "，完整回答。" } })
        send({ type: "content_block_stop", index: 0 })
        send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })
        send({ type: "message_stop" })
        if (!response.destroyed) response.end()
      }, 1800)
    })
  })
  const oldKey = process.env["ANTHROPIC_API_KEY"]
  let host: BrowserWindow | undefined
  let platform: SubappPlatform | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    process.env["ANTHROPIC_API_KEY"] = "test-key"
    const workspace = path.join(root, "workspace")
    const source = path.join(workspace, "subapps", "ai-rnd-workbench")
    await mkdir(path.dirname(source), { recursive: true })
    await cp(fixture, source, { recursive: true })
    await app.whenReady()
    host = new BrowserWindow({ show: false, width: 1200, height: 900 })
    const models = createModelRegistry({ modelId: "test-default", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, catalog: "tokenplan" })
    platform = await SubappPlatform.open({ dataRoot: root, host, workspaceRoot: workspace, preload: path.resolve("apps/desktop/dist/preload/subapp.cjs"), buildWorker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs"), models, model: { provider: "gateway", modelId: "test-default" } })
    const candidate = await platform.buildInstallCandidate({ source, trustedSenderId: host.webContents.id })
    const installation = await platform.confirmInstall({ candidateId: candidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["storage.records", "ai.run"] })
    const ui = host.contentView.children.filter((view): view is WebContentsView => view instanceof WebContentsView)[0]!
    await platform.openUi(installation.installationId)
    const evaluate = async <T>(script: string): Promise<T> => {
      try { return await ui.webContents.executeJavaScript(script) as T }
      catch (error) { throw new Error(`页面操作失败：${script.slice(0, 200)}；${String(error)}`) }
    }
    const waitFor = async (script: string, label: string, timeout = 12000): Promise<void> => {
      const until = Date.now() + timeout
      while (Date.now() < until) {
        if (await evaluate<boolean>(script)) return
        await new Promise(resolve => setTimeout(resolve, 80))
      }
      const details = await evaluate<string>("JSON.stringify({text: document.body.innerText.slice(0, 1200), chat: !!customElements.get('pi-shared-chat'), scripts: Array.from(document.scripts).map(s => s.src)})")
      throw new Error(`等待 ${label} 超时：${details}`)
    }
    await evaluate("window.piSubapp.service.call('create_project', { name: '项目甲' })")
    await evaluate("window.piSubapp.service.call('create_project', { name: '项目乙' })")
    await evaluate("Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('读取数据')).click()")
    await waitFor("!!document.querySelector('pi-shared-chat')?.shadowRoot?.querySelector('textarea')", "宿主聊天组件")
    assert.equal(await evaluate("fetch('/__pi_host/chat/v1/nope.js').then(r => r.status)"), 404)
    const selectProject = async (name: string): Promise<void> => {
      await evaluate(`Array.from(document.querySelectorAll('[role=tab]')).find(b => b.textContent.includes(${JSON.stringify(name)})).click()`)
      await waitFor(`document.querySelector('[role=tab][aria-selected=true]')?.textContent.includes(${JSON.stringify(name)})`, `切换到${name}`)
    }
    const fill = async (value: string): Promise<void> => {
      await evaluate(`(() => { const t = document.querySelector('pi-shared-chat').shadowRoot.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(value)}); t.dispatchEvent(new Event('input', { bubbles: true, composed: true })); })()`)
      await waitFor(`document.querySelector('pi-shared-chat').shadowRoot.querySelector('textarea').value === ${JSON.stringify(value)}`, "编辑草稿")
    }
    const send = async (): Promise<void> => {
      await waitFor("(() => { const button = document.querySelector('pi-shared-chat')?.shadowRoot?.querySelector('button[aria-label=\"发送消息\"]'); return !!button && !button.disabled })()", "发送按钮")
      await evaluate("document.querySelector('pi-shared-chat').shadowRoot.querySelector('button[aria-label=\"发送消息\"]').click()")
    }
    await selectProject("项目甲")
    await fill("甲项目专属内容")
    await selectProject("项目乙")
    await fill("乙项目草稿")
    await selectProject("项目甲")
    await waitFor("document.querySelector('pi-shared-chat').shadowRoot.querySelector('textarea').value === '甲项目专属内容'", "项目草稿恢复")
    await send()
    await waitFor("document.querySelector('pi-shared-chat').shadowRoot.textContent.includes('实时片段')", "流式内容")
    assert.equal(await evaluate("!!document.querySelector('pi-shared-chat').shadowRoot.querySelector('button[aria-label=\"停止生成\"]')"), true)
    await waitFor("document.querySelector('pi-shared-chat').shadowRoot.textContent.includes('完整回答')", "最终回答")
    await waitFor("!document.querySelector('pi-shared-chat').shadowRoot.querySelector('button[aria-label=\"停止生成\"]')", "完成")
    await selectProject("项目乙")
    await waitFor("document.querySelector('pi-shared-chat').shadowRoot.querySelector('textarea').value === '乙项目草稿'", "另一个项目的草稿")
    await send()
    await waitFor("document.querySelector('pi-shared-chat').shadowRoot.textContent.includes('完整回答')", "乙项目回答")
    await waitFor("!document.querySelector('pi-shared-chat').shadowRoot.querySelector('button[aria-label=\"停止生成\"]')", "乙项目完成")
    assert.equal(requests.length, 2)
    assert.ok(requests[0]!.includes("甲项目专属内容"))
    assert.ok(requests[1]!.includes("乙项目草稿"))
    assert.ok(!requests[1]!.includes("甲项目专属内容"), "项目会话不得借用其他项目的上下文")
    await fill("请求停止的内容")
    await send()
    await waitFor("!!document.querySelector('pi-shared-chat').shadowRoot.querySelector('button[aria-label=\"停止生成\"]')", "停止按钮")
    const requestDeadline = Date.now() + 12000
    while (requests.length < 3 && Date.now() < requestDeadline) await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(requests.length, 3, "等待 AI 开始后再验证停止及运行记录恢复")
    await evaluate("document.querySelector('pi-shared-chat').shadowRoot.querySelector('button[aria-label=\"停止生成\"]').click()")
    await waitFor("document.body.textContent.includes('已停止生成')", "停止反馈")
    const dashboard = await evaluate<{ runs: { prompt: string; status: string }[] }>("window.piSubapp.service.call('get_dashboard', {})")
    assert.equal(dashboard.runs.find(run => run.prompt === "请求停止的内容")?.status, "paused")
    console.log("✓ 宿主共享聊天、项目草稿、流式内容、会话隔离及停止恢复通过")
  } finally {
    await platform?.close()
    host?.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (oldKey === undefined) delete process.env["ANTHROPIC_API_KEY"]
    else process.env["ANTHROPIC_API_KEY"] = oldKey
    await rm(root, { recursive: true, force: true })
  }
}
void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
