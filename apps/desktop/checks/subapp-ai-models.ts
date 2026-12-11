import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"

import { createModelRegistry } from "@pi/core"
import type { SubappGrant } from "@pi/shared-types"
import { SubappAiModels } from "../src/main/subapps/ai-models.ts"
import { SubappAiRunGovernor } from "../src/main/subapps/ai-run-governor.ts"
import { createIsolatedHarnessRunner, SubappAiService } from "../src/main/subapps/ai-service.ts"
import { SubappAiSessionManager } from "../src/main/subapps/ai-session-manager.ts"
import { SubappInstallationStore } from "../src/main/subapps/installation-store.ts"
import { SubappSdkBrokerDispatcher } from "../src/main/subapps/sdk-dispatcher.ts"

async function run(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-ai-models-"))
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
  let sessions: SubappAiSessionManager | undefined
  let dispatcher: SubappSdkBrokerDispatcher | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    process.env["ANTHROPIC_API_KEY"] = "test-key"
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    let models = createModelRegistry({ modelId: "test-default", baseUrl, catalog: "tokenplan" })
    let defaultId = "test-default"
    const defaultModel = () => ({ provider: "gateway", modelId: defaultId })
    const installations = new SubappInstallationStore(root)
    const createInstallation = async (id: string, authorized = true) => {
      const grant: SubappGrant = { installationId: id, packageId: id, packageVersion: "1.0.0", grantedAt: 1, capabilities: authorized ? ["ai.run"] : [], scopedCapabilities: [] }
      return await installations.create({ installationId: id, packageId: id, packageVersion: "1.0.0", packageHash: "hash", grant })
    }
    const alpha = await createInstallation("alpha")
    const beta = await createInstallation("beta")
    const denied = await createInstallation("denied", false)
    const catalog = new SubappAiModels(installations, () => models, defaultModel)
    sessions = new SubappAiSessionManager({ dataRoot: path.join(root, "subapps"), models: () => models })
    const service = new SubappAiService({ sessions, governor: new SubappAiRunGovernor(), runner: createIsolatedHarnessRunner(sessions, defaultModel) })
    dispatcher = new SubappSdkBrokerDispatcher(root, { id: "test", root }, async request => await service.run({ installationId: request.installation.installationId, sessionName: request.sessionName, profile: request.profile, prompt: request.prompt, grantedCapabilities: request.installation.grant.capabilities, model: await catalog.resolve(request.installation.installationId, request.modelId), signal: request.signal }), undefined, undefined, undefined, async installation => await catalog.list(installation.installationId))
    const call = async (installation: typeof alpha, source: "ui" | "service", operation: "ai.models" | "ai.run", payload: Record<string, unknown> = {}) => await dispatcher!.dispatch({ installation, source, request: { operation, payload } })
    const runAi = async (installation: typeof alpha, modelId?: string) => await call(installation, "service", "ai.run", { sessionName: "default", profile: "analysis", prompt: "hello", ...(modelId === undefined ? {} : { modelId }) })

    const available = await call(alpha, "ui", "ai.models") as { models: { id: string; name: string }[]; modelId: string }
    assert.equal(available.modelId, "test-default")
    assert.ok(available.models.some(model => model.id === "gpt-6.2-sol"))
    assert.equal(JSON.stringify(available).includes("test-key"), false)
    await runAi(alpha)
    assert.equal(requests.at(-1)?.model, "test-default")
    await catalog.set("alpha", "gpt-6.2-sol")
    assert.equal((await new SubappInstallationStore(root).get("alpha"))?.aiModelId, "gpt-6.2-sol", "选择应持久化")
    assert.equal((await catalog.list("beta")).modelId, "test-default", "不同应用的选择应隔离")
    await runAi(alpha)
    assert.equal(requests.at(-1)?.model, "gpt-6.2-sol", "旧版调用应使用应用所选模型")
    await runAi(alpha, "MiniMax-M4")
    assert.equal(requests.at(-1)?.model, "MiniMax-M4", "显式模型应生效")
    assert.equal((await catalog.list("alpha")).modelId, "gpt-6.2-sol", "单次选择不能修改应用默认值")
    await runAi(beta)
    assert.equal(requests.at(-1)?.model, "test-default")
    await assert.rejects(async () => await call(denied, "ui", "ai.models"), /ai.run/)
    await assert.rejects(async () => await call(alpha, "ui", "ai.run", { sessionName: "default", profile: "analysis", prompt: "hello" }), /Service/)
    await assert.rejects(async () => await runAi(alpha, "unlisted"), /模型目录/)
    await assert.rejects(async () => await catalog.set("alpha", "unlisted"), /模型目录/)
    await catalog.set("alpha", undefined)
    defaultId = "MiniMax-M4"
    await runAi(alpha)
    assert.equal(requests.at(-1)?.model, "MiniMax-M4", "重置后应跟随动态宿主默认模型")
    await catalog.set("alpha", "gpt-6.2-sol")
    models = createModelRegistry({ modelId: "test-default", baseUrl })
    await assert.rejects(async () => await runAi(alpha), /重新选择/, "目录更新后不得静默使用其他模型")
    console.log("✓ SubApp 模型目录、应用隔离、持久化、授权与实际模型请求通过")
  } finally {
    await dispatcher?.close()
    await sessions?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (oldKey === undefined) delete process.env["ANTHROPIC_API_KEY"]
    else process.env["ANTHROPIC_API_KEY"] = oldKey
    await rm(root, { recursive: true, force: true })
  }
}
void run().catch(error => { console.error(error); process.exitCode = 1 })
