import { verify } from "node:crypto"

import type { SubappPackageSignature } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"

export type SubappTrustedPublisher = { keyId: string; publicKeyPem: string }

/** Host trust policy。package 不携带可自我信任的 key；key 仅由 Host / 管理员配置。 */
export class SubappPackageTrustStore {
  readonly #keys = new Map<string, string>()
  readonly #requireSignature: boolean

  constructor(input: { publishers?: readonly SubappTrustedPublisher[]; requireSignature?: boolean } = {}) {
    this.#requireSignature = input.requireSignature ?? false
    for (const publisher of input.publishers ?? []) {
      if (!/^[a-zA-Z0-9._-]{1,128}$/.test(publisher.keyId) || publisher.publicKeyPem.trim() === "") throw new SubappPackageError("受信任发布者配置无效。")
      if (this.#keys.has(publisher.keyId)) throw new SubappPackageError("受信任发布者 keyId 重复。")
      this.#keys.set(publisher.keyId, publisher.publicKeyPem)
    }
  }

  verify(packageHash: string, signature: SubappPackageSignature | undefined): void {
    if (signature === undefined) {
      if (this.#requireSignature) throw new SubappPackageError("Host policy 要求 package 签名。")
      return
    }
    if (signature.algorithm !== "ed25519") throw new SubappPackageError("不支持的 package 签名算法。")
    const publicKey = this.#keys.get(signature.keyId)
    if (publicKey === undefined) throw new SubappPackageError("package 签名者不受 Host 信任。")
    const valid = verify(null, Buffer.from(`pi-subapp-package-v1:${packageHash}`), publicKey, Buffer.from(signature.signature, "base64"))
    if (!valid) throw new SubappPackageError("package 签名校验失败。")
  }
}
