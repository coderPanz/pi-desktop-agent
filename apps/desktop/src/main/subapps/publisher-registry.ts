import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"

import { SubappPackageTrustStore, type SubappTrustedPublisher } from "./package-trust.ts"
import { SubappPackageError } from "./package-store.ts"

export type SubappPublisherRecord = SubappTrustedPublisher & { addedAt: number; revokedAt?: number }

/** 持久化 Host 发布者目录；撤销不会删除历史 key，以便审计与明确拒绝旧签名。 */
export class SubappPublisherRegistry {
  readonly #file: string
  constructor(dataRoot: string) { this.#file = path.join(path.resolve(dataRoot), "subapps", "trust", "publishers.json") }

  async list(): Promise<readonly SubappPublisherRecord[]> { return (await this.#read()).publishers }
  async activeTrust(requireSignature = true): Promise<SubappPackageTrustStore> {
    const publishers = (await this.list()).filter(record => record.revokedAt === undefined).map(({ keyId, publicKeyPem, origin }) => ({ keyId, publicKeyPem, origin }))
    return new SubappPackageTrustStore({ publishers, requireSignature })
  }
  async add(publisher: SubappTrustedPublisher): Promise<void> {
    const state = await this.#read()
    if (state.publishers.some(record => record.keyId === publisher.keyId)) throw new SubappPackageError("发布者 keyId 已存在；请轮换为新 keyId。")
    const trust = new SubappPackageTrustStore({ publishers: [publisher] }); void trust
    state.publishers.push({ ...publisher, addedAt: Date.now() }); await this.#write(state)
  }
  async revoke(keyId: string): Promise<void> {
    const state = await this.#read(); const record = state.publishers.find(value => value.keyId === keyId)
    if (record === undefined) throw new SubappPackageError("发布者 keyId 不存在。")
    if (record.revokedAt === undefined) { record.revokedAt = Date.now(); await this.#write(state) }
  }
  async #read(): Promise<{ publishers: SubappPublisherRecord[] }> {
    return await readFile(this.#file, "utf8").then(value => JSON.parse(value) as { publishers: SubappPublisherRecord[] }).catch(error => ((error as NodeJS.ErrnoException).code === "ENOENT" ? { publishers: [] } : Promise.reject(error)))
  }
  async #write(value: { publishers: SubappPublisherRecord[] }): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true }); const temporary = `${this.#file}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`); await rename(temporary, this.#file)
  }
}
