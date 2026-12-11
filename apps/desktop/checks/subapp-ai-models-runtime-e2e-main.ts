import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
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
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-ai-sdk-"))
  const requests: { model: string }[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", chunk => { body += String(chunk) })
    request.on("end", () => {
      const input = JSON.parse(body) as { model: string }
      requests.push(input)
      const events = [
        { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", content: [], model: input.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `model:${input.model}` } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
    })
  })
  const oldKey = process.env["ANTHROPIC_API_KEY"]
  let host: BrowserWindow | undefined
  let platform: SubappPlatform | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    process.env["ANTHROPIC_API_KEY"] = "test-key"
    const workspace = path.join(root, "workspace")
    const source = path.join(workspace, "subapps", "model-test")
    await mkdir(path.join(source, "ui"), { recursive: true })
    await mkdir(path.join(source, "service"), { recursive: true })
    await writeFile(path.join(source, "manifest.json"), JSON.stringify({
      formatVersion: 2, apiVersion: 1, packageId: "model-test", packageVersion: "1.0.0", name: "Model test", description: "验证模型 SDK。",
      ui: { entry: "ui/index.html" }, service: { entry: "service/index.js", methods: [{ name: "run_ai", allowedCallers: ["ui"], requiredCapabilities: ["ai.run"], inputSchema: { type: "object", properties: { modelId: { type: "string" } }, required: ["modelId"], additionalProperties: false }, outputSchema: { type: "object", properties: { output: { type: "string" } }, required: ["output"], additionalProperties: false } }] }, capabilities: [{ name: "ai.run", required: true, reason: "运行 AI。" }],
    }))
    await writeFile(path.join(source, "ui/index.html"), `<!doctype html><button id="run">开始</button><p id="status"></p><script>document.querySelector('#run').onclick = async () => { const catalog = await window.piSubapp.ai.models(); if (!catalog.modelId) { document.querySelector('#status').textContent = '无模型'; return } const result = await window.piSubapp.service.call('run_ai', { modelId: catalog.modelId }); document.querySelector('#status').textContent = [window.piSubapp.supports('ai.models'), window.piSubapp.supports('ai.run.modelId'), catalog.modelId, result.output].join('|') }</script>`)
    await writeFile(path.join(source, "service/index.ts"), `window.piSubapp.service.handle('run_ai', async input => input.modelId === 'legacy' ? await window.piSubapp.ai.run('default', 'analysis', 'hello') : await window.piSubapp.ai.run('default', 'analysis', 'hello', { modelId: input.modelId }))`)
    await app.whenReady()
    host = new BrowserWindow({ show: false })
    const models = createModelRegistry({ modelId: "test-default", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, catalog: "tokenplan" })
    platform = await SubappPlatform.open({ dataRoot: root, host, workspaceRoot: workspace, preload: path.resolve("apps/desktop/dist/preload/subapp.cjs"), buildWorker: path.resolve("apps/desktop/dist/build/subapp-build-worker.mjs"), models, model: { provider: "gateway", modelId: "test-default" } })
    const empty = await platform.diagnoseSubapp({ source, cases: [], uiSteps: [{ action: "click", selector: "#run" }, { action: "textIncludes", selector: "#status", value: "无模型" }] })
    assert.deepEqual(empty.runtime.uiSteps.map(step => step.status), ["passed", "passed"])
    assert.equal(empty.runtime.deniedRequests, 0)
    const result = await platform.diagnoseSubapp({ source, cases: [], aiFixtures: [{ sessionName: "default", profile: "analysis", prompt: "hello", output: "模拟回答" }], uiSteps: [{ action: "click", selector: "#run" }, { action: "textIncludes", selector: "#status", value: "true|true|diagnostic-model|模拟回答" }] })
    assert.deepEqual(result.runtime.uiSteps.map(step => step.status), ["passed", "passed"])
    assert.equal(result.runtime.aiFixturesUsed, 1)
    assert.equal(result.runtime.deniedRequests, 0)
    const candidate = await platform.buildInstallCandidate({ source, trustedSenderId: host.webContents.id })
    const installation = await platform.confirmInstall({ candidateId: candidate.candidateId, trustedSenderId: host.webContents.id, grantedCapabilities: ["ai.run"] })
    const ui = host.contentView.children.filter((view): view is WebContentsView => view instanceof WebContentsView)[0]!
    await platform.openUi(installation.installationId)
    await platform.setAiModel(installation.installationId, "gpt-6.2-sol")
    const selected = await ui.webContents.executeJavaScript("window.piSubapp.ai.models()") as { modelId: string }
    assert.equal(selected.modelId, "gpt-6.2-sol")
    const legacy = await ui.webContents.executeJavaScript("window.piSubapp.service.call('run_ai', { modelId: 'legacy' }, { timeoutMs: 30000 })") as { output: string }
    assert.ok(legacy.output.includes("model:gpt-6.2-sol"))
    assert.equal(requests.at(-1)?.model, "gpt-6.2-sol", "不传模型参数的旧版应用应使用所选模型")
    const explicit = await ui.webContents.executeJavaScript("window.piSubapp.service.call('run_ai', { modelId: 'MiniMax-M4' }, { timeoutMs: 30000 })") as { output: string }
    assert.ok(explicit.output.includes("model:MiniMax-M4"))
    assert.equal(requests.at(-1)?.model, "MiniMax-M4", "显式指定的模型应到达网关")
    console.log("✓ SubApp UI/Service 模型 SDK、应用选择及实际模型请求通过")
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
