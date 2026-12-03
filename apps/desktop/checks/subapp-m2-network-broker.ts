import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { SubappInstallation } from "@pi/shared-types"
import { SubappSdkBrokerDispatcher } from "../src/main/subapps/sdk-dispatcher.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m2-network-"))
  const server = createServer((request, response) => {
    if (request.url === "/redirect") { response.writeHead(302, { location: "/" }); response.end(); return }
    if (request.url === "/large") { response.write(Buffer.alloc(700_000)); response.end(Buffer.alloc(700_000)); return }
    response.end("network-ok")
  })
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    const installation: SubappInstallation = {
      installationId: "network-test", packageId: "network-test", packageVersion: "1.0.0", packageHash: "hash", state: "ready", createdAt: 1, updatedAt: 1,
      grant: { installationId: "network-test", packageId: "network-test", packageVersion: "1.0.0", grantedAt: 1, capabilities: ["network.fetch"], scopedCapabilities: [{ name: "network.fetch", scopes: ["host:127.0.0.1", "method:GET"] }] },
    }
    const dispatcher = new SubappSdkBrokerDispatcher(root, { id: "workspace", root })
    const value = await dispatcher.dispatch({ installation, source: "service", request: { operation: "network.fetch", payload: { url: `http://127.0.0.1:${port}/`, method: "GET" } } })
    assert.deepEqual(value, { status: 200, body: "network-ok" })
    await assert.rejects(async () => await dispatcher.dispatch({ installation, source: "service", request: { operation: "network.fetch", payload: { url: `http://localhost:${port}/`, method: "GET" } } }), /scope/)
    await assert.rejects(async () => await dispatcher.dispatch({ installation, source: "service", request: { operation: "network.fetch", payload: { url: `http://user:password@127.0.0.1:${port}/`, method: "GET" } } }), /凭据/)
    await assert.rejects(async () => await dispatcher.dispatch({ installation, source: "service", request: { operation: "network.fetch", payload: { url: `http://127.0.0.1:${port}/redirect`, method: "GET" } } }), /重定向/)
    await assert.rejects(async () => await dispatcher.dispatch({ installation, source: "service", request: { operation: "network.fetch", payload: { url: `http://127.0.0.1:${port}/large`, method: "GET" } } }), /超过 1 MiB/)
    const audit = (await readFile(path.join(root, "subapps/audit/sdk.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as { outcome: string; payloadKeys: string[] })
    assert.deepEqual(audit.map(event => event.outcome), ["allowed", "denied", "denied", "denied", "denied"])
    assert.deepEqual(audit[0]?.payloadKeys, ["method", "url"])
    await dispatcher.close()
    console.log("✓ M2 Network Broker｜host / method grant 与响应上限路径通过")
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M2 Network Broker 失败", error); process.exitCode = 1 })
