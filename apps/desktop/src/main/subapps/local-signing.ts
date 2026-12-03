import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import { safeStorage } from "electron"

import { SubappPackageError } from "./package-store.ts"
import { SubappPackageSigner } from "./package-signer.ts"
import type { SubappPublisherRegistry } from "./publisher-registry.ts"

/** 本机构建身份只由 Host 使用；已有密钥无法解密时不能自动换新。 */
export class SubappLocalSigning {
  readonly #file: string
  readonly #registry: SubappPublisherRegistry
  #loading?: Promise<SubappPackageSigner>

  constructor(dataRoot: string, registry: SubappPublisherRegistry) {
    this.#file = path.join(path.resolve(dataRoot), "subapps", "trust", "local-signing-key.bin")
    this.#registry = registry
  }

  async signer(): Promise<SubappPackageSigner> {
    this.#loading ??= this.#load().catch(error => { this.#loading = undefined; throw error })
    return await this.#loading
  }

  async #load(): Promise<SubappPackageSigner> {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === "linux" && ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())))
      throw new SubappPackageError("系统密钥存储不可用，无法签名本机 Subapp。")
    const records = await this.#registry.list()
    let encrypted: Buffer | undefined = await readFile(this.#file).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    })
    if (encrypted === undefined) {
      if (records.some(record => record.origin === "local")) throw new SubappPackageError("本机 Subapp 签名密钥丢失，拒绝自动更换身份。")
      const { privateKey } = generateKeyPairSync("ed25519")
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
      encrypted = safeStorage.encryptString(pem)
      await mkdir(path.dirname(this.#file), { recursive: true })
      await writeFile(this.#file, encrypted, { mode: 0o600, flag: "wx" })
    }
    let privateKeyPem: string
    try { privateKeyPem = safeStorage.decryptString(encrypted) }
    catch { throw new SubappPackageError("本机 Subapp 签名密钥无法解密，拒绝自动更换身份。") }
    let publicKeyPem: string
    let keyId: string
    try {
      const privateKey = createPrivateKey(privateKeyPem)
      if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("invalid key")
      const publicKey = createPublicKey(privateKey)
      publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString()
      keyId = `local-${createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 32)}`
    } catch { throw new SubappPackageError("本机 Subapp 签名密钥无效。") }
    const existing = records.find(record => record.keyId === keyId)
    if (existing !== undefined && (existing.revokedAt !== undefined || existing.origin !== "local" || existing.publicKeyPem !== publicKeyPem))
      throw new SubappPackageError("本机 Subapp 签名身份已撤销或不匹配。")
    if (existing === undefined) {
      if (records.some(record => record.origin === "local")) throw new SubappPackageError("本机 Subapp 签名身份不匹配，拒绝自动更换。")
      await this.#registry.add({ keyId, publicKeyPem, origin: "local" })
    }
    return new SubappPackageSigner({ keyId, privateKeyPem })
  }
}
