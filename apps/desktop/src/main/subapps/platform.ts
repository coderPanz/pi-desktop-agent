import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import type { BrowserWindow } from "electron"
import type { ModelRef, Registry, ToolRegistration } from "@earendil-works/pi-durable"
import { createPiRegistry } from "@pi/core"
import type { SubappCapabilityName, SubappInstallCandidate, SubappInstallReview, SubappInstallation, SubappPackageManifest } from "@pi/shared-types"

import { createElectronSubappJobExecutor, createElectronSubappToolRpc, ElectronSubappRuntimeFactory, installSubappProtocol } from "./electron-runtime-adapter.ts"
import { SubappInstallationStore } from "./installation-store.ts"
import { SubappInstaller } from "./installer.ts"
import { SubappPackageBuilder } from "./package-builder.ts"
import { SubappInstallCandidateStore, SubappPackageError } from "./package-store.ts"
import { SubappRuntimeManager } from "./runtime-manager.ts"
import { SubappSdkBrokerDispatcher } from "./sdk-dispatcher.ts"
import { SubappAiSessionManager } from "./ai-session-manager.ts"
import { SubappAiRunGovernor } from "./ai-run-governor.ts"
import { createIsolatedHarnessRunner, SubappAiService } from "./ai-service.ts"
import { SubappExtensionRegistry } from "./extension-registry.ts"
import { SubappJobScheduler } from "./job-scheduler.ts"
import { SubappJobResourceGovernor } from "./job-resource-governor.ts"

/** M1 主进程装配：package 引用校验 → installation lifecycle → sandboxed runtime。 */
export class SubappPlatform {
  readonly installations: SubappInstallationStore
  readonly runtimes: SubappRuntimeManager
  readonly #builder: SubappPackageBuilder
  readonly #candidates: SubappInstallCandidateStore
  readonly #installer: SubappInstaller
  readonly #sdk: SubappSdkBrokerDispatcher
  readonly aiSessions: SubappAiSessionManager
  readonly #extensions: SubappExtensionRegistry
  readonly #host: BrowserWindow
  readonly jobs: SubappJobScheduler
  readonly jobResources: SubappJobResourceGovernor

  private constructor(input: { host: BrowserWindow; installations: SubappInstallationStore; runtimes: SubappRuntimeManager; builder: SubappPackageBuilder; candidates: SubappInstallCandidateStore; installer: SubappInstaller; sdk: SubappSdkBrokerDispatcher; aiSessions: SubappAiSessionManager; extensions: SubappExtensionRegistry; jobs: SubappJobScheduler; jobResources: SubappJobResourceGovernor }) {
    this.#host = input.host
    this.installations = input.installations
    this.runtimes = input.runtimes
    this.#builder = input.builder
    this.#candidates = input.candidates
    this.#installer = input.installer
    this.#sdk = input.sdk
    this.aiSessions = input.aiSessions
    this.#extensions = input.extensions
    this.jobs = input.jobs
    this.jobResources = input.jobResources
  }

  static async open(input: { dataRoot: string; host: BrowserWindow; preload: string; buildWorker: string; workspaceRoot: string; model?: ModelRef; registry?: Registry<ToolRegistration> }): Promise<SubappPlatform> {
    installSubappProtocol()
    const installations = new SubappInstallationStore(input.dataRoot)
    const workspaceRoot = path.resolve(input.workspaceRoot)
    const workspaceId = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 24)
    const aiSessions = new SubappAiSessionManager({ dataRoot: path.join(input.dataRoot, "subapps") })
    const ai = input.model === undefined ? undefined : new SubappAiService({ sessions: aiSessions, governor: new SubappAiRunGovernor(), runner: createIsolatedHarnessRunner(aiSessions, input.model) })
    const jobResources = new SubappJobResourceGovernor()
    const sdk = new SubappSdkBrokerDispatcher(input.dataRoot, { id: workspaceId, root: workspaceRoot }, ai === undefined ? undefined : async request => await ai.run({ installationId: request.installation.installationId, sessionName: request.sessionName, profile: request.profile, prompt: request.prompt, grantedCapabilities: request.installation.grant.capabilities }), usage => jobResources.charge(usage))
    const extensions = new SubappExtensionRegistry(input.registry ?? createPiRegistry(), createElectronSubappToolRpc())
    const jobs = new SubappJobScheduler({ dataRoot: input.dataRoot, executor: createElectronSubappJobExecutor() })
    const runtimes = new SubappRuntimeManager({
      installations,
      onStopped: installationId => extensions.uninstall(installationId),
      factory: new ElectronSubappRuntimeFactory({
        host: input.host,
        preload: input.preload,
        resolvePackage: async installation => await resolvePackage(input.dataRoot, installation),
        dispatcher: sdk,
        onServiceCrash: (installationId, message) => { void runtimes.fail(installationId, message) },
        onUiClose: installationId => runtimes.hideUi(installationId),
      }),
    })
    const candidates = new SubappInstallCandidateStore()
    return new SubappPlatform({
      host: input.host,
      installations,
      runtimes: runtimes,
      candidates,
      builder: new SubappPackageBuilder({ dataRoot: input.dataRoot, worker: input.buildWorker }),
      installer: new SubappInstaller({ candidates, installations }),
      sdk,
      aiSessions,
      extensions,
      jobs,
      jobResources,
    })
  }

  async enqueueJob(installationId: string, input: Record<string, unknown> = {}) {
    const installation = await this.installations.get(installationId)
    if (installation?.state !== "ready") throw new SubappPackageError("仅 ready 的 Subapp 可以创建后台 Job。")
    return await this.jobs.enqueue({ installationId, trigger: "manual", input })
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
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    const installation = await this.#installer.confirm(input)
    await this.runtimes.start(installation.installationId)
    this.#extensions.install({ packageId: installation.packageId, installationId: installation.installationId, extension: candidate.manifest.extension, grant: installation.grant })
    return (await this.installations.get(installation.installationId)) ?? installation
  }

  /** 只由 Host 计算并控制 Subapp UI 的位置；可信主窗口不能指定原始 bounds。 */
  async listInstallations(): Promise<readonly SubappInstallation[]> { return await this.installations.list() }
  openUi(installationId: string): void {
    const { width, height } = this.#host.getContentBounds()
    this.runtimes.showUi(installationId, { x: 0, y: 0, width, height })
  }
  closeUi(installationId: string): void { this.runtimes.hideUi(installationId) }

  /** Host / 用户撤销 grant 时立即停 Runtime 并卸载所有主对话 Tool Proxy；不允许在旧 Runtime 内热降权。 */
  async revokeCapabilities(installationId: string, capabilities: readonly SubappCapabilityName[]): Promise<SubappInstallation> {
    const installation = await this.installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    const revoked = new Set(capabilities)
    const grant = {
      ...installation.grant,
      capabilities: installation.grant.capabilities.filter(capability => !revoked.has(capability)),
      scopedCapabilities: installation.grant.scopedCapabilities.filter(capability => !revoked.has(capability.name)),
    }
    await this.installations.updateGrant(installationId, grant)
    await this.runtimes.disable(installationId)
    return (await this.installations.get(installationId)) ?? installation
  }

  /** 应用重启后只恢复此前 ready 的 installation；缺 package 或启动失败保持 failed，不回退到主进程执行。 */
  async restore(): Promise<void> {
    await this.jobs.recover()
    const installations = await this.installations.list()
    for (const installation of installations) {
      if (installation.state !== "ready") continue
      await this.installations.transition(installation.installationId, "disabled")
      await this.runtimes.start(installation.installationId)
    }
  }

  async close(): Promise<void> {
    await this.runtimes.stopAll()
    this.#extensions.close()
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
