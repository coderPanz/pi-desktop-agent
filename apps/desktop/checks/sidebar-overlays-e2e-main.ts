import assert from "node:assert/strict"
import { readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { app, BrowserWindow, WebContentsView } from "electron"

const pause = async (): Promise<void> => await new Promise(resolve => setTimeout(resolve, 100))

async function run(): Promise<void> {
  await app.whenReady()
  const root = process.env["PI_SIDEBAR_OVERLAY_FIXTURE"]
  assert.ok(root)
  const assets = path.resolve("apps/desktop/dist/renderer/assets")
  const css = (await readdir(assets)).find(name => name.endsWith(".css"))
  assert.ok(css, "需要先构建桌面应用样式")
  const html = path.join(root, "index.html")
  await writeFile(html, `<!doctype html><link rel="stylesheet" href="${pathToFileURL(path.join(assets, css)).href}"><div id="root"></div><script src="./ui.js"></script>`)
  const host = new BrowserWindow({ show: false, useContentSize: true, width: 720, height: 480, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const subapp = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  try {
    host.contentView.addChildView(subapp)
    subapp.setBounds({ x: 272, y: 8, width: 440, height: 464 })
    await Promise.all([host.loadFile(html), subapp.webContents.loadURL("data:text/html,<body style='background:red'>SubApp</body>")])
    const web = host.webContents
    const evaluate = async <T>(expression: string): Promise<T> => await web.executeJavaScript(expression) as T
    const click = async (selector: string): Promise<void> => { await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); await pause() }
    const checkVisible = async (selector: string): Promise<void> => {
      const rect = await evaluate<{ left: number; right: number; top: number; bottom: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom} })()`)
      assert.ok(rect.left >= 0 && rect.right <= subapp.getBounds().x, `${selector} 不应被子应用原生视图遮挡：${JSON.stringify(rect)}`)
      assert.ok(rect.top >= 0 && rect.bottom <= 480, `${selector} 应在窗口可视区域内：${JSON.stringify(rect)}`)
    }
    await pause()
    await click('[aria-label="example-app 的操作"]')
    await checkVisible('[role="menu"]')
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent.trim())`), ["刷新", "关闭", "切换模型", "重命名", "卸载"])
    await click('[role="menuitem"]')
    assert.deepEqual(await evaluate("window.sidebarOverlayEvents"), ["reload"])
    await click('[aria-label="example-app 的操作"]')
    await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === '切换模型').click()`)
    await pause()
    await checkVisible('[role="menu"]')
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent.trim())`), ["使用默认模型", "第一个模型", "第二个模型"])
    await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === '第二个模型').click()`)
    await pause()
    assert.deepEqual(await evaluate("window.sidebarOverlayEvents"), ["reload", "model:second"])
    await click('[aria-label="example-app 的操作"]')
    await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === '切换模型').click()`)
    await pause()
    await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === '使用默认模型').click()`)
    await pause()
    assert.deepEqual(await evaluate("window.sidebarOverlayEvents"), ["reload", "model:second", "model:default"])

    await click('[data-conversation-menu]')
    await checkVisible('[role="menu"]')
    await click('[role="menuitem"]')
    await checkVisible('[role="alertdialog"]')
    await click('[role="alertdialog"] button:first-of-type')
    assert.equal(await evaluate('document.querySelector(\'[role="alertdialog"]\') === null'), true)
    await click('[data-conversation-menu]')
    await checkVisible('[role="menu"]')
    await evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === '置顶').click()`)
    await pause()
    assert.deepEqual(await evaluate("window.sidebarOverlayEvents"), ["reload", "model:second", "model:default", "pin"])
    console.log("✓ 子应用原生视图显示时，侧栏操作菜单和会话删除确认均可见且可操作")
  } finally {
    if (!subapp.webContents.isDestroyed()) subapp.webContents.close()
    host.destroy()
  }
}

void run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
