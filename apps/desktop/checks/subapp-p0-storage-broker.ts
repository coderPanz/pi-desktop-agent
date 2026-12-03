import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  StorageBroker,
  StorageDeniedError,
  StorageQuotaError,
  type StorageContext,
} from "../src/main/subapps/storage-broker.ts"

const alphaId = "alpha-installation"
const betaId = "beta-installation"
const alphaWorkspaceOne: StorageContext = { installationId: alphaId, workspaceId: "workspace-one", conversationId: "conversation-one" }
const alphaWorkspaceTwo: StorageContext = { installationId: alphaId, workspaceId: "workspace-two", conversationId: "conversation-two" }
const betaContext: StorageContext = { installationId: betaId, workspaceId: "workspace-one", conversationId: "conversation-one" }

const run = async (): Promise<void> => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-p0-storage-"))
  let alpha = await StorageBroker.open({
    dataRoot,
    installationId: alphaId,
    quotas: { maxKvBytesPerScope: 48, maxRecordsPerScope: 1, maxBlobBytesPerScope: 8 },
  })
  const beta = await StorageBroker.open({ dataRoot, installationId: betaId })

  try {
    alpha.setKv(alphaWorkspaceOne, "installation", "theme", "dark")
    assert.equal(alpha.getKv(alphaWorkspaceTwo, "installation", "theme"), "dark")
    assert.equal(beta.getKv(betaContext, "installation", "theme"), undefined)

    alpha.setKv(alphaWorkspaceOne, "workspace", "project", "one")
    assert.equal(alpha.getKv(alphaWorkspaceTwo, "workspace", "project"), undefined)
    alpha.setKv(alphaWorkspaceOne, "conversation", "draft", "only-c1")
    assert.equal(alpha.getKv({ ...alphaWorkspaceOne, conversationId: "conversation-two" }, "conversation", "draft"), undefined)

    alpha.setKv(alphaWorkspaceOne, "ephemeral", "panel", "open")
    assert.equal(alpha.getKv(alphaWorkspaceOne, "ephemeral", "panel"), "open")

    alpha.putRecord(alphaWorkspaceOne, "workspace", "tasks", "task-1", { title: "P0" })
    assert.deepEqual(alpha.listRecords(alphaWorkspaceOne, "workspace", "tasks"), [{ key: "task-1", value: { title: "P0" } }])
    await assert.rejects(
      async () => alpha.putRecord(alphaWorkspaceOne, "workspace", "tasks", "task-2", { title: "overflow" }),
      error => error instanceof StorageQuotaError,
    )

    const blob = await alpha.putBlob(alphaWorkspaceOne, "workspace", new TextEncoder().encode("blob-p0"))
    assert.equal(new TextDecoder().decode(await alpha.getBlob(alphaWorkspaceOne, "workspace", blob.id)), "blob-p0")
    assert.equal(await alpha.getBlob(alphaWorkspaceTwo, "workspace", blob.id), undefined)
    await assert.rejects(
      async () => alpha.putBlob(alphaWorkspaceOne, "workspace", new Uint8Array(9)),
      error => error instanceof StorageQuotaError,
    )

    await assert.rejects(
      async () => alpha.getKv({ ...alphaWorkspaceOne, installationId: betaId }, "installation", "theme"),
      error => error instanceof StorageDeniedError,
    )
    await assert.rejects(
      async () => alpha.setKv(alphaWorkspaceOne, "installation", "large", "x".repeat(64)),
      error => error instanceof StorageQuotaError,
    )

    await alpha.close()
    alpha = await StorageBroker.open({
      dataRoot,
      installationId: alphaId,
      quotas: { maxKvBytesPerScope: 48, maxRecordsPerScope: 1, maxBlobBytesPerScope: 8 },
    })
    assert.equal(alpha.getKv(alphaWorkspaceOne, "installation", "theme"), "dark")
    assert.equal(alpha.getKv(alphaWorkspaceOne, "ephemeral", "panel"), undefined)
    assert.equal(new TextDecoder().decode(await alpha.getBlob(alphaWorkspaceOne, "workspace", blob.id)), "blob-p0")

    await alpha.close()
    await StorageBroker.deleteInstallationData(dataRoot, alphaId)
    alpha = await StorageBroker.open({ dataRoot, installationId: alphaId })
    assert.equal(alpha.getKv(alphaWorkspaceOne, "installation", "theme"), undefined)
    assert.equal(await alpha.getBlob(alphaWorkspaceOne, "workspace", blob.id), undefined)

    console.log("✓ P0.7 Storage Broker｜四级 scope、KV、records、Blob、配额、升级保留与卸载删除通过")
  } finally {
    await alpha.close()
    await beta.close()
    await rm(dataRoot, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("P0.7 Storage Broker 失败", error)
  process.exitCode = 1
})
