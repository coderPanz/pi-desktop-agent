import { randomUUID } from "node:crypto"

import type { SubappCapabilityName, SubappGrant, SubappInstallation } from "@pi/shared-types"

import type { SubappInstallationStore } from "./installation-store.ts"
import { SubappPackageError } from "./package-store.ts"
import type { SubappInstallCandidateStore } from "./package-store.ts"

/** 把 renderer 的明确授权转成 installation；renderer 不能传入 manifest、hash 或 installation state。 */
export class SubappInstaller {
  readonly #candidates: SubappInstallCandidateStore
  readonly #installations: SubappInstallationStore

  constructor(input: { candidates: SubappInstallCandidateStore; installations: SubappInstallationStore }) {
    this.#candidates = input.candidates
    this.#installations = input.installations
  }

  async confirm(input: { candidateId: string; trustedSenderId: number; grantedCapabilities: readonly SubappCapabilityName[]; now?: number }): Promise<SubappInstallation> {
    const now = input.now ?? Date.now()
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId, now)
    const requested = new Map(candidate.manifest.capabilities.map(capability => [capability.name, capability]))
    const granted = [...new Set(input.grantedCapabilities)]
    if (granted.some(capability => !requested.has(capability))) throw new SubappPackageError("不能授予 package 未声明的 capability。")
    if ([...requested.values()].some(capability => capability.required && !granted.includes(capability.name)))
      throw new SubappPackageError("必须授予 package 声明为必需的 capability。")

    // 所有输入先校验，最后才消费 token，避免用户修正 grant 时意外失去 candidate。
    this.#candidates.consume(input.candidateId, input.trustedSenderId, now)
    const installationId = randomUUID()
    const grant: SubappGrant = {
      installationId,
      packageId: candidate.manifest.packageId,
      packageVersion: candidate.manifest.packageVersion,
      grantedAt: now,
      capabilities: granted,
      scopedCapabilities: candidate.manifest.capabilities
        .filter(capability => granted.includes(capability.name))
        .map(capability => ({ name: capability.name, scopes: capability.scopes ?? [] })),
    }
    return await this.#installations.create({
      installationId,
      packageId: candidate.manifest.packageId,
      packageVersion: candidate.manifest.packageVersion,
      packageHash: candidate.packageHash,
      grant,
      now,
    })
  }
}
