import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { app, BrowserWindow } from "electron"
import { failedInput, entryImages, entryText } from "@pi/shared-types"
import type { IpcChannel, IpcRequest } from "@pi/shared-types"
import { DesktopRuntime } from "../src/main/runtime.ts"

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
const image = { type: "image" as const, mimeType: "image/png" as const, data: png }
const waitFor = async (predicate: () => boolean | Promise<boolean>, message: string): Promise<void> => {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error(message)
}

async function run(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-chat-images-"))
  const requests: unknown[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", chunk => { body += String(chunk) })
    request.on("end", () => {
      requests.push(JSON.parse(body) as unknown)
      const events = [
        { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", content: [], model: "test-vision", stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "已收到图片" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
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
    process.env["ANTHROPIC_MODEL"] = "test-vision"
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
    const { conversationId } = await invoke("conv.create", {})
    const rejected = await runtime.router.handle("conv.submit", { conversationId, text: "", images: [{ ...image, mimeType: "image/jpeg" }] })
    assert.equal(rejected.ok, false, "不匹配的图片类型必须在主进程被拒绝")
    assert.equal((await runtime.router.handle("conv.submit", { conversationId, text: "", images: Array(5).fill(image) })).ok, false, "图片数量必须受到限制")
    assert.equal((await runtime.router.handle("conv.submit", { conversationId, text: "", images: [{ ...image, data: "not-base64" }] })).ok, false, "非法图片内容必须被拒绝")
    await invoke("conv.submit", { conversationId, text: "", images: [image] })
    await waitFor(() => requests.length > 0, "模型没有收到图片请求")
    const requestJson = JSON.stringify(requests[0])
    assert.ok(requestJson.includes(png), "模型请求必须包含原图，而不是占位文字")
    assert.ok(requestJson.includes('"type":"image"'))
    await waitFor(async () => (await invoke("conv.submission", { conversationId }))?.status === "done", "模型响应未完成")
    const opened = await invoke("conv.open", { conversationId })
    const entry = opened.snapshot.entries.find(item => item.kind === "pi.user")
    assert.ok(entry)
    assert.deepEqual(entryImages(entry), [image])
    assert.equal(entryText(entry), "")
    assert.deepEqual(failedInput({ id: 1, conversationId, entryId: entry.id, status: "unanswered", reason: "error", message: "failed" }, opened.snapshot), { text: "", images: [image] })
    assert.equal((await invoke("conv.list", {})).find(item => item.id === conversationId)?.title, "图片")
    const mixed = await invoke("conv.create", {})
    await invoke("conv.submit", { conversationId: mixed.conversationId, text: "请分析图片", images: [image] })
    await waitFor(() => requests.length > 1, "模型没有收到图文混合请求")
    assert.ok(JSON.stringify(requests[1]).includes("请分析图片"))
    assert.ok(JSON.stringify(requests[1]).includes(png))
    await waitFor(async () => (await invoke("conv.submission", { conversationId: mixed.conversationId }))?.status === "done", "图文混合请求未完成")
    await runtime.close()
    runtime = await DesktopRuntime.open(options)
    const restored = await invoke("conv.open", { conversationId })
    assert.deepEqual(entryImages(restored.snapshot.entries.find(item => item.kind === "pi.user")!), [image], "重启后应恢复图片")

    const uiPath = process.env["PI_CHAT_IMAGE_UI"]
    assert.ok(uiPath)
    const html = path.join(root, "index.html")
    await writeFile(html, `<!doctype html><div id="root"></div><script src="${uiPath}"></script>`)
    window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
    await window.loadFile(html)
    const web = window.webContents
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector("textarea")') as boolean, "输入框未加载")
    await web.executeJavaScript(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), c => c.charCodeAt(0));
      const data = new DataTransfer(); data.items.add(new File([bytes], 'clip.png', {type:'image/png'}));
      const input = document.querySelector('textarea');
      input.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}));
      input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}));
    })()`)
    await waitFor(async () => await web.executeJavaScript("window.imageCheck.sent.length === 1") as boolean, "粘贴后回车未发送")
    assert.deepEqual(await web.executeJavaScript("window.imageCheck.sent[0]"), { text: "", images: [image] })
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "发送失败后图片草稿未保留")
    await web.executeJavaScript('window.imageCheck.accept = true; document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript('window.imageCheck.sent.length === 2 && !document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "发送成功后图片草稿未清除")
    await web.executeJavaScript(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), c => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], 'one.png', {type:'image/png'}));
      data.items.add(new File([bytes], 'two.png', {type:'image/png'}));
      const input = document.querySelector('textarea');
      input.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}));
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '请分析图片'); input.dispatchEvent(new Event('input', {bubbles:true}));
    })()`)
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'img[alt="待发送图片 2"]\')') as boolean, "多图预览未加载")
    await web.executeJavaScript(`(() => {
      document.querySelector('[aria-label="移除图片 1"]').click();
      const input = document.querySelector('textarea');
      input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', shiftKey:true, bubbles:true, cancelable:true}));
      input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', isComposing:true, bubbles:true, cancelable:true}));
    })()`)
    assert.equal(await web.executeJavaScript("window.imageCheck.sent.length"), 2, "换行和输入法组合不能发送")
    await web.executeJavaScript('document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript("window.imageCheck.sent.length === 3") as boolean, "图文混合消息未发送")
    assert.deepEqual(await web.executeJavaScript("window.imageCheck.sent[2]"), { text: "请分析图片", images: [image] })
    console.log("✓ 图片粘贴、图文发送、删除、失败保留、模型请求、历史恢复和图片会话标题通过")
  } finally {
    window?.destroy()
    await runtime?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}
void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
