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

    await web.executeJavaScript(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), c => c.charCodeAt(0));
      const files = new DataTransfer(); files.items.add(new File([bytes], 'selected.png', {type:'image/png'}));
      const input = document.querySelector('input[type=file]');
      input.files = files.files; input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`)
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "选择图片后未显示预览")
    await web.executeJavaScript('document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript("window.imageCheck.sent.length === 4") as boolean, "选择的图片未发送")
    assert.deepEqual(await web.executeJavaScript("window.imageCheck.sent[3]"), { text: "", images: [image] })
    await waitFor(async () => await web.executeJavaScript('!document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "发送后选择的图片未清除")

    const initialHeight = await web.executeJavaScript('document.querySelector("textarea").getBoundingClientRect().height') as number
    await web.executeJavaScript(`(() => {
      const input = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '第一行\\n第二行\\n第三行\\n第四行\\n第五行'); input.dispatchEvent(new Event('input', {bubbles:true}));
    })()`)
    await waitFor(async () => await web.executeJavaScript(`document.querySelector('textarea').getBoundingClientRect().height > ${initialHeight}`) as boolean, "多行输入没有自动增高")
    await web.executeJavaScript(`(() => {
      const input = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, ''); input.dispatchEvent(new Event('input', {bubbles:true}));
    })()`)
    await waitFor(async () => await web.executeJavaScript(`document.querySelector('textarea').getBoundingClientRect().height <= ${initialHeight}`) as boolean, "清空后输入框没有恢复高度")
    await web.executeJavaScript('document.querySelector(\'[aria-label="选择模型与思考强度"]\').click()')
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[aria-label="当前会话模型"]\')') as boolean, "模型选择器没有打开")
    await web.executeJavaScript('document.querySelector(\'[aria-label="当前会话模型"]\').click()')
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[aria-label="搜索当前会话模型"]\')') as boolean, "模型搜索没有打开")
    await web.executeJavaScript(`(() => {
      const search = document.querySelector('[aria-label="搜索当前会话模型"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(search, '第二个'); search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await waitFor(async () => await web.executeJavaScript('document.querySelectorAll(\'[role="option"]\').length === 1') as boolean, "模型搜索没有过滤选项")
    await web.executeJavaScript('document.querySelector(\'[aria-label="搜索当前会话模型"]\').dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript('document.querySelector(\'[aria-label="选择模型与思考强度"]\').textContent.includes("第二个模型")') as boolean, "模型切换后没有更新")
    await web.executeJavaScript('document.querySelector(\'[aria-label="当前会话模型"]\').click()')
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[aria-label="搜索当前会话模型"]\')') as boolean, "模型菜单没有重新打开")
    await web.executeJavaScript('document.querySelector(\'[aria-label="搜索当前会话模型"]\').dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true}))')
    assert.equal(await web.executeJavaScript('document.querySelector(\'[aria-label="当前会话模型"]\').getAttribute("aria-expanded")'), "false", "Escape 应关闭下拉菜单")
    await web.executeJavaScript('document.querySelector(\'[aria-label="打开测试设置"]\').focus()')
    await waitFor(async () => await web.executeJavaScript('document.querySelector(\'[role="tooltip"]\')?.textContent === "测试设置提示"') as boolean, "键盘焦点没有显示统一提示")
    await web.executeJavaScript('document.querySelector(\'[aria-label="打开测试设置"]\').click()')
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[role="dialog"][aria-label="模型设置"]\')') as boolean, "模型设置没有打开")
    await waitFor(async () => await web.executeJavaScript('document.activeElement.getAttribute("aria-label") === "关闭"') as boolean, "弹窗没有获得焦点")
    await web.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Tab", shiftKey:true, bubbles:true, cancelable:true}))')
    assert.equal(await web.executeJavaScript('document.querySelector(\'[role="dialog"]\').contains(document.activeElement)'), true, "键盘焦点应停留在弹窗中")
    await web.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript('!document.querySelector(\'[role="dialog"]\')') as boolean, "Escape 应关闭设置弹窗")
    assert.equal(await web.executeJavaScript('document.activeElement.getAttribute("aria-label")'), "打开测试设置", "关闭弹窗后应恢复焦点")
    await web.executeJavaScript('window.imageCheck.setRunning(true)')
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[aria-label="停止生成"]\')') as boolean, "生成时没有停止入口")
    assert.equal(await web.executeJavaScript('document.querySelector(\'[aria-label="选择模型与思考强度"]\').disabled'), true, "生成中应禁用模型切换")
    await web.executeJavaScript(`(() => {
      const input = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '排队消息'); input.dispatchEvent(new Event('input', {bubbles:true}));
      document.querySelector('[aria-label="停止生成"]').click();
    })()`)
    assert.equal(await web.executeJavaScript("window.imageCheck.aborted"), 1, "停止按钮没有触发中断")
    await web.executeJavaScript('document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript("window.imageCheck.sent.length === 5") as boolean, "生成中无法提交排队消息")
    assert.deepEqual(await web.executeJavaScript("window.imageCheck.sent[4]"), { text: "排队消息", images: [] })
    console.log("✓ 图片粘贴与选择、多行输入、模型切换、生成时停止和排队发送、模型请求及历史恢复通过")
  } finally {
    window?.destroy()
    await runtime?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}
void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
