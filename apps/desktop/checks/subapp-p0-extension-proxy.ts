import assert from "node:assert/strict"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createPiRegistry } from "@pi/core"
import { Type } from "typebox"

import {
  createSubappExtensionProxy,
  createInstalledSubappExtensionProxy,
  type SubappToolRpc,
  type SubappToolRpcRequest,
} from "../src/main/subapps/extension-proxy.ts"

const calls: SubappToolRpcRequest[] = []
let available = true
const rpc: SubappToolRpc = {
  async invoke(request) {
    calls.push(request)
    if (!available) return { ok: false, code: "runtime_unavailable", message: "Subapp Service Runtime 未运行。" }
    return {
      ok: true,
      output: "Subapp 已完成摘要。",
      structuredOutput: { summary: `摘要：${String((request.args as { text: string }).text)}` },
    }
  },
}

const run = async (): Promise<void> => {
  const registry = createPiRegistry()
  registry.install(createSubappExtensionProxy({
    packageId: "research-helper",
    installationId: "research-installation",
    tools: [{
      name: "summarize",
      description: "将输入文本总结为一句话。",
      parameters: Type.Object({ text: Type.String() }),
    }],
  }, rpc))

  const registered = registry.snapshot().tools().find(entry => entry.tool.name === "user.research-helper.summarize")?.tool
  if (registered === undefined) throw new Error("Host Registry 未注册 Subapp Extension Proxy tool。")
  const success = await registered.execute({ text: "P0 Extension Proxy" }, {} as never, BACKGROUND_CONTEXT)
  assert.equal(success.isError, undefined)
  assert.deepEqual(success.structuredOutput, { ok: true, result: { summary: "摘要：P0 Extension Proxy" } })
  assert.equal(calls.length, 1)
  assert.deepEqual(
    { installationId: calls[0]?.installationId, packageId: calls[0]?.packageId, toolName: calls[0]?.toolName, args: calls[0]?.args },
    {
      installationId: "research-installation",
      packageId: "research-helper",
      toolName: "summarize",
      args: { text: "P0 Extension Proxy" },
    },
  )
  assert.match(calls[0]?.requestId ?? "", /^[0-9a-f-]{36}$/)

  available = false
  const unavailable = await registered.execute({ text: "second call" }, {} as never, BACKGROUND_CONTEXT)
  assert.equal(unavailable.isError, true)
  assert.deepEqual(unavailable.structuredOutput, {
    ok: false,
    code: "runtime_unavailable",
    message: "Subapp Service Runtime 未运行。",
  })

  const filtered = createInstalledSubappExtensionProxy({
    packageId: "research-helper",
    installationId: "research-installation",
    extension: { formatVersion: 1, tools: [{ name: "read", description: "读取", parameters: {}, requiredCapabilities: ["workspace.read"] }, { name: "write", description: "写入", parameters: {}, requiredCapabilities: ["workspace.write"] }] },
    grant: { installationId: "research-installation", packageId: "research-helper", packageVersion: "1.0.0", grantedAt: 0, capabilities: ["workspace.read"], scopedCapabilities: [] },
    rpc,
  })
  assert.equal(filtered?.tools?.length, 1)

  assert.throws(
    () => createSubappExtensionProxy({
      packageId: "research-helper",
      installationId: "research-installation",
      tools: [{ name: "invalid-name", description: "x", parameters: Type.Object({}) }],
    }, rpc),
    /无效或重复/,
  )
  console.log("✓ P0.5 Extension Proxy｜静态 manifest、Host proxy、Service RPC 与结构化结果通过")
}

void run().catch(error => {
  console.error("P0.5 Extension Proxy 失败", error)
  process.exitCode = 1
})
