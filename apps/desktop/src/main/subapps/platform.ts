import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import type { BrowserWindow } from "electron"
import type { ModelRef } from "@earendil-works/pi-durable"
import type { SubappCapabilityName, SubappInstallCandidate, SubappInstallReview, SubappInstallation, SubappPackageManifest } from "@pi/shared-types"

import { ElectronSubappRuntimeFactory, installSubappProtocol } from "./electron-runtime-adapter.ts"
import { SubappInstallationStore } from "./installation-store.ts"
import { SubappInstaller } from "./installer.ts"
import { SubappPackageBuilder } from "./package-builder.ts"
import { SubappInstallCandidateStore, SubappPackageError } from "./package-store.ts"
import { SubappRuntimeManager } from "./runtime-manager.ts"
import { SubappSdkBrokerDispatcher } from "./sdk-dispatcher.ts"
import { SubappAiSessionManager } from "./ai-session-manager.ts"
import { SubappAiRunGovernor } from "./ai-run-governor.ts"
import { createIsolatedHarnessRunner, SubappAiService } from "./ai-service.ts"

/** M1 主进程装配：package 引用校验 → installation lifecycle → sandboxed runtime。 */
export class SubappPlatform {
  readonly installations: SubappInstallationStore
  readonly runtimes: SubappRuntimeManager
  readonly #builder: SubappPackageBuilder
  readonly #candidates: SubappInstallCandidateStore
  readonly #installer: SubappInstaller
  readonly #sdk: SubappSdkBrokerDispatcher
  readonly aiSessions: SubappAiSessionManager

  private constructor(input: { installations: SubappInstallationStore; runtimes: SubappRuntimeManager; builder: SubappPackageBuilder; candidates: SubappInstallCandidateStore; installer: SubappInstaller; sdk: SubappSdkBrokerDispatcher; aiSessions: SubappAiSessionManager }) {
    this.installations = input.installations
    this.runtimes = input.runtimes
    this.#builder = input.builder
    this.#candidates = input.candidates
    this.#installer = input.installer
    this.#sdk = input.sdk
    this.aiSessions = input.aiSessions
  }

  static async open(input: { dataRoot: string; host: BrowserWindow; preload: string; buildWorker: string; workspaceRoot: string; model?: ModelRef }): Promise<SubappPlatform> {
    installSubappProtocol()
    const installations = new SubappInstallationStore(input.dataRoot)
    const workspaceRoot = path.resolve(input.workspaceRoot)
    const workspaceId = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 24)
    const aiSessions = new SubappAiSessionManager({ dataRoot: path.join(input.dataRoot, "subapps") })
    const ai = input.model === undefined ? undefined : new SubappAiService({ sessions: aiSessions, governor: new SubappAiRunGovernor(), runner: createIsolatedHarnessRunner(aiSessions, input.model) })
    const sdk = new SubappSdkBrokerDispatcher(input.dataRoot, { id: workspaceId, root: workspaceRoot }, ai === undefined ? undefined : async request => await ai.run({ installationId: request.installation.installationId, sessionName: request.sessionName, profile: request.profile, prompt: request.prompt, grantedCapabilities: request.installation.grant.capabilities }))
    const runtimes = new SubappRuntimeManager({
      installations,
      factory: new ElectronSubappRuntimeFactory({
        host: input.host,
        preload: input.preload,
        resolvePackage: async installation => await resolvePackage(input.dataRoot, installation),
        dispatcher: sdk,
      }),
    })
    const candidates = new SubappInstallCandidateStore()
    return new SubappPlatform({
      installations,
      runtimes,
      candidates,
      builder: new SubappPackageBuilder({ dataRoot: input.dataRoot, worker: input.buildWorker }),
      installer: new SubappInstaller({ candidates, installations }),
      sdk,
      aiSessions,
    })
  }

  async buildInstallCandidate(input: { manifest: SubappPackageManifest; source: string; trustedSenderId: number; ttlMs?: number }): Promise<SubappInstallCandidate> {
    const published = await this.#builder.buildAndPublish(input.manifest, input.source)
    return this.#candidates.create({ packageHash: published.packageHash, manifest: input.manifest, trustedSenderId: input.trustedSenderId, ttlMs: input.ttlMs ?? 5 * 60_000 })
  }

  getInstallReview(input: { candidateId: string; trustedSenderId: number }): SubappInstallReview {
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    return { candidateId: candidate.candidateId, packageHash: candidate.packageHash, expiresAt: candidate.expiresAt, manifest: candidate.manifest }
  }

  async confirmInstall(input: { candidateId: string; trustedSenderId: number; grantedCapabilities: readonly SubappCapabilityName[] }): Promise<SubappInstallation> {
    const installation = await this.#installer.confirm(input)
    await this.runtimes.start(installation.installationId)
    return (await this.installations.get(installation.installationId)) ?? installation
  }

  /** 应用重启后只恢复此前 ready 的 installation；缺 package 或启动失败保持 failed，不回退到主进程执行。 */
  async restore(): Promise<void> {
    const installations = await this.installations.list()
    for (const installation of installations) {
      if (installation.state !== "ready") continue
      await this.installations.transition(installation.installationId, "disabled")
      await this.runtimes.start(installation.installationId)
    }
  }

  async close(): Promise<void> {
    await this.runtimes.stopAll()
    await this.#sdk.close()
    await this.aiSessions.close()
  }
}

const resolvePackage = async (dataRoot: string, installation: SubappInstallation): Promise<string> => {
  const root = path.join(path.resolve(dataRoot), "subapps", "packages", installation.packageId, "versions", installation.packageVersion)
  const hash = await readFile(path.join(root, ".package-hash"), "utf8").then(value => value.trim()).catch(() => undefined)
  if (hash === undefined || hash !== installation.packageHash)
    throw new SubappPackageError("installation 引用的不可变 package 不存在或内容 hash 不匹配。")
  return root
}
