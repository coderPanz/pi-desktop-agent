import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  CapabilityBroker,
  CapabilityDeniedError,
  type BrokerContext,
  type CapabilitySet,
} from "../src/main/subapps/capability-broker.ts"

const installationId = "p0-broker-installation"
const workspaceId = "p0-broker-workspace"
const context: BrokerContext = { installationId, workspaceId, source: "service" }
const command = { program: process.execPath, args: ["--version"] }
const allowed: CapabilitySet = {
  contexts: ["service"],
  files: { workspaceRead: true, workspaceWrite: true },
  commands: [command],
  network: { hosts: ["127.0.0.1"], methods: ["GET"] },
}

const expectDenied = async (operation: () => Promise<unknown>): Promise<void> => {
  await assert.rejects(operation, error => error instanceof CapabilityDeniedError)
}

const listen = async (server: ReturnType<typeof createServer>): Promise<number> => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("无法获得 P0 Network Broker 测试端口。")
  return address.port
}

const close = async (server: ReturnType<typeof createServer>): Promise<void> => {
  await new Promise<void>((resolve, reject) => server.close(error => (error === undefined ? resolve() : reject(error))))
}

const run = async (): Promise<void> => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-p0-broker-"))
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" })
    response.end("broker-network-ok")
  })

  try {
    const port = await listen(server)
    const broker = new CapabilityBroker({
      installationId,
      workspaceId,
      workspaceRoot,
      requested: allowed,
      grant: allowed,
      policy: allowed,
    })

    await broker.writeWorkspace(context, "allowed.txt", "broker-file-ok")
    assert.equal(await broker.readWorkspace(context, "allowed.txt"), "broker-file-ok")
    await expectDenied(async () => await broker.readWorkspace(context, "../outside.txt"))
    await expectDenied(async () => await broker.readWorkspace({ ...context, workspaceId: "forged-workspace" }, "allowed.txt"))

    const commandResult = await broker.runCommand(context, command)
    assert.equal(commandResult.exitCode, 0)
    assert.match(commandResult.stdout, /^v\d+/)
    await expectDenied(async () => await broker.runCommand(context, { program: process.execPath, args: ["-e", "process.exit(0)"] }))

    const response = await broker.fetch(context, { url: `http://127.0.0.1:${port}/ok` })
    assert.equal(await response.text(), "broker-network-ok")
    await expectDenied(async () => await broker.fetch(context, { url: `http://localhost:${port}/not-allowed` }))

    broker.setGrant({ ...allowed, files: { workspaceRead: false, workspaceWrite: false } })
    await expectDenied(async () => await broker.readWorkspace(context, "allowed.txt"))
    await expectDenied(async () => await broker.writeWorkspace(context, "revoked.txt", "must-not-write"))

    assert.deepEqual(
      broker.auditEvents.map(event => [event.capability, event.outcome]),
      [
        ["workspace.write", "allowed"],
        ["workspace.read", "allowed"],
        ["workspace.read", "denied"],
        ["workspace.read", "denied"],
        ["command.run", "allowed"],
        ["command.run", "denied"],
        ["network.fetch", "allowed"],
        ["network.fetch", "denied"],
        ["workspace.read", "denied"],
        ["workspace.write", "denied"],
      ],
    )
    console.log("✓ P0.3 Capability Broker｜文件、命令、网络、跨 scope 伪造、撤销与审计通过")
  } finally {
    await close(server)
    await rm(workspaceRoot, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("P0.3 Capability Broker 失败", error)
  process.exitCode = 1
})
