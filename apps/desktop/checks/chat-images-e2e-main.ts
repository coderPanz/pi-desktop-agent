import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow } from "electron"
import { failedInput, entryImages, entryText } from "@pi/shared-types"
import type { IpcChannel, IpcRequest } from "@pi/shared-types"
import { DesktopRuntime } from "../src/main/runtime.ts"

// Keep Electron alive while cleanup runs, so failures reach the final error handler.
app.on("window-all-closed", () => {})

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
    const mixedEntry = (await invoke("conv.open", { conversationId: mixed.conversationId })).snapshot.entries.find(item => item.kind === "pi.user")
    assert.ok(mixedEntry)
    await runtime.close()
    runtime = await DesktopRuntime.open(options)
    const restored = await invoke("conv.open", { conversationId })
    assert.deepEqual(entryImages(restored.snapshot.entries.find(item => item.kind === "pi.user")!), [image], "重启后应恢复图片")

    const uiPath = process.env["PI_CHAT_IMAGE_UI"]
    const cssPath = process.env["PI_CHAT_IMAGE_CSS"]
    assert.ok(uiPath)
    assert.ok(cssPath)
    const html = path.join(root, "index.html")
    await writeFile(html, `<!doctype html><link rel="stylesheet" href="${pathToFileURL(cssPath).href}"><div id="root"></div><script src="${pathToFileURL(uiPath).href}"></script>`)
    window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
    await window.loadFile(html)
    const web = window.webContents
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector("textarea")') as boolean, "输入框未加载")
    const messageEntries = [
      { ...mixedEntry, id: 101 },
      { ...entry, id: 102 },
      { ...entry, id: 103, model: [{ role: "user", content: [image, image, image, image] }] },
      { ...entry, id: 104, model: [{ role: "user", content: "第一行\nhttps://example.com" }] },
    ]
    await web.executeJavaScript(`window.imageCheck.setEntries(${JSON.stringify(messageEntries)})`)
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[data-entry-id="103"] img\')') as boolean, "历史消息图片未渲染")
    const layout = await web.executeJavaScript(`(() => {
      const mixed = document.querySelector('[data-entry-id="101"]');
      const thumbnail = mixed.querySelector('button');
      const picture = thumbnail.querySelector('img');
      const bubble = mixed.querySelector('p');
      const thumbRect = thumbnail.getBoundingClientRect();
      const bubbleRect = bubble.getBoundingClientRect();
      const rowRect = mixed.getBoundingClientRect();
      return { width: thumbRect.width, height: thumbRect.height, fit: getComputedStyle(picture).objectFit,
        above: thumbRect.bottom <= bubbleRect.top, imageRight: rowRect.right - thumbRect.right,
        textRight: rowRect.right - bubbleRect.right, text: bubble.textContent,
        separate: !bubble.contains(thumbnail), emptyBubble: !!document.querySelector('[data-entry-id="102"] p'),
        multiple: document.querySelectorAll('[data-entry-id="103"] button').length,
        link: document.querySelector('[data-entry-id="104"] a')?.getAttribute('href'),
        whitespace: getComputedStyle(document.querySelector('[data-entry-id="104"] p')).whiteSpace };
    })()`)
    assert.deepEqual(layout, { width: 80, height: 80, fit: "cover", above: true, imageRight: 0, textRight: 0, text: "请分析图片", separate: true, emptyBubble: false, multiple: 4, link: "https://example.com", whitespace: "pre-wrap" }, "图片和文字应独立右对齐，纯图片不显示空气泡")
    await web.executeJavaScript(`document.querySelector('[data-entry-id="103"]').parentElement.style.width = '220px'`)
    assert.equal(await web.executeJavaScript(`(() => { const buttons = [...document.querySelectorAll('[data-entry-id="103"] button')]; return buttons[2].getBoundingClientRect().top > buttons[0].getBoundingClientRect().top })()`), true, "空间不足时多图应换行")
    await web.executeJavaScript(`document.querySelector('[data-entry-id="101"] button').focus(); document.activeElement.click()`)
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'[role="dialog"][aria-label="图片预览"]\')') as boolean, "原图预览未打开")
    assert.equal(await web.executeJavaScript('document.querySelector(\'[role="dialog"] img\').src'), `data:image/png;base64,${png}`, "预览应使用原始图片")
    assert.equal(await web.executeJavaScript('document.activeElement.getAttribute("aria-label")'), "关闭图片预览", "预览打开时应聚焦关闭按钮")
    await web.executeJavaScript('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript('!document.querySelector(\'[role="dialog"]\')') as boolean, "Escape 应关闭图片预览")
    assert.equal(await web.executeJavaScript('document.activeElement.getAttribute("aria-label")'), "查看发送的图片 1", "关闭预览应恢复焦点")
    await web.executeJavaScript(`document.querySelector('[data-entry-id="103"] button').click()`)
    await web.executeJavaScript(`document.querySelector('[aria-label="关闭图片预览"]').click()`)
    await waitFor(async () => await web.executeJavaScript('!document.querySelector(\'[role="dialog"]\')') as boolean, "关闭按钮应关闭图片预览")
    await web.executeJavaScript('window.imageCheck.setEntries([])')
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
    await web.executeJavaScript(`(() => {
      const button = document.querySelector('[aria-label="打开测试设置"]');
      button.focus({preventScroll: true});
      // Hidden Electron windows have an activeElement but do not emit focusin.
      if (!document.hasFocus()) button.dispatchEvent(new FocusEvent('focusin', {bubbles: true}));
    })()`)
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

    await web.executeJavaScript("window.imageCheck.setDraftMode(true)")
    await waitFor(async () => await web.executeJavaScript('document.querySelector(\'[aria-label="当前会话"]\')?.textContent === "1" && !!window.draftCheck') as boolean, "草稿验证页面没有加载")
    const switchConversation = async (id: number): Promise<void> => {
      await web.executeJavaScript(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === '切换会话 ${id}').click()`)
      await waitFor(async () => await web.executeJavaScript(`document.querySelector('[aria-label="当前会话"]').textContent === '${id}'`) as boolean, `没有切换到会话 ${id}`)
    }
    const setText = async (value: string): Promise<void> => {
      await web.executeJavaScript(`(() => { const input = document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', {bubbles: true})); })()`)
    }
    await setText("会话一草稿\n第二行")
    await web.executeJavaScript(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), c => c.charCodeAt(0));
      const data = new DataTransfer(); data.items.add(new File([bytes], 'draft.png', {type:'image/png'}));
      document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}));
      Array.from(document.querySelectorAll('button')).find(button => button.textContent === '切换会话 3').click();
    })()`)
    await waitFor(async () => await web.executeJavaScript('document.querySelector(\'[aria-label="当前会话"]\').textContent === "3"') as boolean, "粘贴图片后没有切换会话")
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "", "其他会话不应显示前一个会话的草稿")
    await setText("会话三草稿")
    await switchConversation(1)
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "会话一草稿\n第二行", "切换回来应恢复文本草稿")
    await waitFor(async () => await web.executeJavaScript('!!document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "切换回来应恢复正在读取的图片草稿")
    await web.executeJavaScript(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === '打开工坊').click()`)
    await waitFor(async () => await web.executeJavaScript('!document.querySelector("textarea")') as boolean, "工坊未打开")
    await web.executeJavaScript(`Array.from(document.querySelectorAll('button')).find(button => button.textContent === '返回会话').click()`)
    await waitFor(async () => await web.executeJavaScript('document.querySelector("textarea")?.value === "会话一草稿\\n第二行" && !!document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "离开工坊后应恢复图文草稿")

    await switchConversation(2)
    await setText("新会话未发送草稿")
    await switchConversation(3)
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "会话三草稿", "各会话草稿应互相独立")
    assert.equal(await web.executeJavaScript('document.querySelector(\'[aria-label="最近会话"]\').textContent.includes("2")'), true, "有草稿的新会话应出现在最近会话")
    assert.equal(await web.executeJavaScript("window.draftCheck.deleted.includes(2)"), false, "有草稿的新会话不能被自动删除")
    await switchConversation(2)
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "新会话未发送草稿")
    await web.executeJavaScript("window.draftCheck.pauseDelete = true")
    await switchConversation(4)
    await switchConversation(3)
    await waitFor(async () => await web.executeJavaScript('typeof window.draftCheck.resolveDelete === "function"') as boolean, "空会话清理未开始")
    await switchConversation(1)
    await web.executeJavaScript("window.draftCheck.resolveDelete()")
    await waitFor(async () => await web.executeJavaScript("window.draftCheck.deleted.includes(4)") as boolean, "没有草稿的新会话仍应清理")
    assert.equal(await web.executeJavaScript('document.querySelector(\'[aria-label="当前会话"]\').textContent'), "1", "延迟清理不能覆盖用户之后的会话选择")
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "会话一草稿\n第二行", "延迟清理不能影响当前草稿")

    await web.executeJavaScript('document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript("window.draftCheck.sent.length === 1") as boolean, "草稿未发起发送")
    assert.deepEqual(await web.executeJavaScript("window.draftCheck.sent[0]"), { conversationId: 1, text: "会话一草稿\n第二行", images: [image] })
    await switchConversation(3)
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "会话三草稿", "发送中切换会话不能覆盖其他草稿")
    await switchConversation(1)
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").disabled'), true, "返回后同一会话仍应保持发送中")
    await web.executeJavaScript("window.draftCheck.resolveSend(false)")
    await waitFor(async () => await web.executeJavaScript('!document.querySelector("textarea").disabled') as boolean, "失败后应恢复编辑")
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "会话一草稿\n第二行", "发送失败应保留草稿")
    assert.equal(await web.executeJavaScript('!!document.querySelector(\'img[alt="待发送图片 1"]\')'), true, "发送失败应保留图片")
    await web.executeJavaScript('document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))')
    await waitFor(async () => await web.executeJavaScript("window.draftCheck.sent.length === 2") as boolean, "重试未发起")
    await switchConversation(3)
    await web.executeJavaScript("window.draftCheck.resolveSend(true)")
    await switchConversation(1)
    await waitFor(async () => await web.executeJavaScript('document.querySelector("textarea").value === "" && !document.querySelector(\'img[alt="待发送图片 1"]\')') as boolean, "发送成功应只清除所属会话的草稿")
    await switchConversation(3)
    assert.equal(await web.executeJavaScript('document.querySelector("textarea").value'), "会话三草稿", "其他会话草稿不能随发送成功被清除")

    const completed = process.env["PI_CHAT_IMAGE_DONE"]
    assert.ok(completed)
    await writeFile(completed, "ok")
    console.log("✓ 会话草稿切换与发送、图片消息、模型切换、模型请求及历史恢复通过")
  } finally {
    window?.destroy()
    await runtime?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}
void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
