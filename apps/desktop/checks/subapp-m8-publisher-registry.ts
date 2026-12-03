import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SubappPublisherRegistry } from "../src/main/subapps/publisher-registry.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m8-publishers-"))
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const registry = new SubappPublisherRegistry(root)
    await registry.add({ keyId: "publisher-v1", publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() })
    const hash = "a".repeat(64); const signature = { keyId: "publisher-v1", algorithm: "ed25519" as const, signature: sign(null, Buffer.from(`pi-subapp-package-v1:${hash}`), privateKey).toString("base64") }
    ;(await registry.activeTrust()).verify(hash, signature)
    await registry.revoke("publisher-v1")
    assert.equal((await registry.list())[0]?.revokedAt !== undefined, true)
    const active = await registry.activeTrust()
    assert.throws(() => active.verify(hash, signature), /不受 Host 信任/)
    console.log("✓ M8 Publisher Registry｜持久化 key、撤销与 active trust 过滤通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M8 Publisher Registry 失败", error); process.exitCode = 1 })
