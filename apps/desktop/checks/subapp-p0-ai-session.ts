import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createModels } from "@earendil-works/pi-ai"
import { createPiRegistry, createStorage, HarnessHost } from "@pi/core"

import { SubappAiSessionManager } from "../src/main/subapps/ai-session-manager.ts"

const run = async (): Promise<void> => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-p0-ai-"))
  const mainStorageFile = path.join(dataRoot, "host", "main.sqlite")
  const mainHost = await HarnessHost.open({
    storage: await createStorage({ kind: "file", file: mainStorageFile }),
    registry: createPiRegistry(),
    models: createModels(),
  }, BACKGROUND_CONTEXT)
  const sessions = new SubappAiSessionManager({ dataRoot })

  try {
    await sessions.saveContextSnapshot("beta-installation", { id: "selected-content-01", createdAt: 2, source: "user-selected-main-conversation", content: { text: "用户明确选择的上下文" } })
    assert.deepEqual(await sessions.readContextSnapshot("beta-installation", "selected-content-01"), { id: "selected-content-01", createdAt: 2, source: "user-selected-main-conversation", content: { text: "用户明确选择的上下文" } })
    assert.equal(await sessions.readContextSnapshot("alpha-installation", "selected-content-01"), undefined)
    const alpha = await sessions.openDefault("alpha-installation")
    const beta = await sessions.openDefault("beta-installation", {
      id: "user-approved-snapshot-01",
      createdAt: 1,
      source: "user-selected-main-conversation",
    })
    const alphaWorkspace = await sessions.openSession({ installationId: "alpha-installation", name: "workspace", profile: "coding-readonly", grantedCapabilities: ["workspace.read", "workspace.write", "command.run"] })

    assert.notEqual(alpha.storageFile, mainStorageFile)
    assert.notEqual(beta.storageFile, mainStorageFile)
    assert.notEqual(alpha.storageFile, beta.storageFile)
    assert.notEqual(alpha.storageFile, alphaWorkspace.storageFile)
    assert.equal(alphaWorkspace.sessionId, "subapp:alpha-installation:workspace")
    assert.equal(alphaWorkspace.profile, "coding-readonly")
    assert.deepEqual(alphaWorkspace.toolNames, [])
    assert.deepEqual(alphaWorkspace.allowedTools, ["workspace.read"])
    assert.equal(alpha.contextSnapshot, undefined)
    assert.deepEqual(beta.contextSnapshot, {
      id: "user-approved-snapshot-01",
      createdAt: 1,
      source: "user-selected-main-conversation",
    })
    assert.deepEqual(alpha.toolNames, [])
    assert.deepEqual(beta.toolNames, [])
    assert.match(alpha.sessionId, /^subapp:alpha-installation:default$/)
    assert.match(beta.sessionId, /^subapp:beta-installation:default$/)
    assert.notEqual(alpha.storageFile, path.join(dataRoot, "host", "main.sqlite"))

    await assert.rejects(
      async () => await sessions.openSession({ installationId: "alpha-installation", name: "../forged", profile: "analysis" }),
      /名称无效/,
    )
    await assert.rejects(
      async () => await sessions.openDefault("../forged-installation"),
      /受验证的 installationId/,
    )

    const previousConversationId = alpha.conversationId
    await sessions.closeInstallation("alpha-installation")
    const alphaReopened = await sessions.openDefault("alpha-installation")
    assert.equal(alphaReopened.conversationId, previousConversationId)
    assert.equal(alphaReopened.contextSnapshot, undefined)

    console.log("✓ P0.4 独立 AI Session｜独立 SQLite、空工具集、显式快照与重启恢复通过")
  } finally {
    await sessions.close()
    await mainHost.close(BACKGROUND_CONTEXT)
    await rm(dataRoot, { recursive: true, force: true })
  }
}

void run().catch(error => {
  console.error("P0.4 独立 AI Session 失败", error)
  process.exitCode = 1
})
