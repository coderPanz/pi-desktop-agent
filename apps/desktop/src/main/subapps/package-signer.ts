import { createPrivateKey, sign } from "node:crypto"

import type { SubappPackageSignature } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"

/** 仅受控 Host / 发布工具使用；private key 永不进入 Subapp bundle、manifest、renderer 或 IPC。 */
export class SubappPackageSigner {
  readonly #keyId: string
  readonly #privateKeyPem: string
  constructor(input: { keyId: string; privateKeyPem: string }) {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(input.keyId) || input.privateKeyPem.trim() === "") throw new SubappPackageError("package signing key 配置无效。")
    this.#keyId = input.keyId; this.#privateKeyPem = input.privateKeyPem
  }
  get keyId(): string { return this.#keyId }
  sign(packageHash: string): SubappPackageSignature {
    try {
      return { keyId: this.#keyId, algorithm: "ed25519", signature: sign(null, Buffer.from(`pi-subapp-package-v1:${packageHash}`), createPrivateKey(this.#privateKeyPem)).toString("base64") }
    } catch { throw new SubappPackageError("package signing private key 无效或非 Ed25519。") }
  }
}
