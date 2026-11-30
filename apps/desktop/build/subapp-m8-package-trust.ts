import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { SubappPackageManifest } from "@pi/shared-types"
import { hashSubappPackage, SubappPackageStore } from "../src/main/subapps/package-store.ts"
import { SubappPackageTrustStore } from "../src/main/subapps/package-trust.ts"
import { SubappPackageSigner } from "../src/main/subapps/package-signer.ts"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m8-trust-"))
  try {
    const bundle = path.join(root, "bundle"); await mkdir(path.join(bundle, "ui"), { recursive: true }); await mkdir(path.join(bundle, "service"), { recursive: true })
    await writeFile(path.join(bundle, "ui/index.html"), "<!doctype html>"); await writeFile(path.join(bundle, "service/index.js"), "")
    const manifest: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, packageId: "signed-app", packageVersion: "1.0.0", name: "Signed", description: "签名测试", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [] }
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const store = new SubappPackageStore(root, { trust: new SubappPackageTrustStore({ publishers: [{ keyId: "test", publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() }], requireSignature: true }) })
    const hash = await hashSubappPackage(manifest, bundle)
    const signature = { keyId: "test", algorithm: "ed25519" as const, signature: sign(null, Buffer.from(`pi-subapp-package-v1:${hash}`), privateKey).toString("base64") }
    await store.publish({ ...manifest, packageVersion: "1.0.1" }, bundle, signature).then(() => assert.fail("签名绑定旧 hash 应拒绝"), error => assert.match(String(error), /签名校验失败/))
    await assert.rejects(async () => await store.publish(manifest, bundle), /要求 package 签名/)
    await store.publish(manifest, bundle, hash => new SubappPackageSigner({ keyId: "test", privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }).sign(hash))
    console.log("✓ M8 Package Trust｜Ed25519 签名、信任发布者与失败关闭通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M8 Package Trust 失败", error); process.exitCode = 1 })
