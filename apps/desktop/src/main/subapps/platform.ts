import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import type { BrowserWindow } from "electron"
import type { ModelRef, Registry, ToolRegistration } from "@earendil-works/pi-durable"
import type { Models } from "@earendil-works/pi-ai"
import { createPiRegistry } from "@pi/core"
import type { SubappCapabilityName, SubappDiagnosticEvent, SubappDiagnosticKind, SubappInstallCandidate, SubappInstallReview, SubappInstallation, SubappJobSummary, SubappPackageManifest } from "@pi/shared-types"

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
import { SubappDiagnostics } from "./diagnostics.ts"
import { SubappStorageMigrations } from "./storage-migrations.ts"
import { assertSubappUpgradeCompatibility } from "./upgrade-compatibility.ts"
import type { SubappPackageTrustStore } from "./package-trust.ts"

/** 子应用只占据右侧 Agent 工作区；尺寸与 renderer 侧栏状态保持一致。 */
const compactSidebarWidth = 64
const expandedSidebarWidth = 264
const subappWorkspaceBounds = (window: BrowserWindow, sidebarCollapsed: boolean): { x: number; y: number; width: number; height: number } => {
  const { width, height } = window.getContentBounds()
  const x = sidebarCollapsed ? compactSidebarWidth : expandedSidebarWidth
  const y = 0
  const inset = 8
  return {
    x: x + inset,
    y: y + inset,
    width: Math.max(1, width - x - inset * 2),
    height: Math.max(1, height - y - inset * 2),
  }
}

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
  readonly #hostVersion: string
  readonly #dataRoot: string
  readonly jobs: SubappJobScheduler
  readonly jobResources: SubappJobResourceGovernor
  readonly diagnostics: SubappDiagnostics
  readonly migrations: SubappStorageMigrations
  #visibleInstallationId: string | undefined
  #sidebarCollapsed = false
  #resizeListener: (() => void) | undefined

  private constructor(input: { host: BrowserWindow; hostVersion: string; dataRoot: string; installations: SubappInstallationStore; runtimes: SubappRuntimeManager; builder: SubappPackageBuilder; candidates: SubappInstallCandidateStore; installer: SubappInstaller; sdk: SubappSdkBrokerDispatcher; aiSessions: SubappAiSessionManager; extensions: SubappExtensionRegistry; jobs: SubappJobScheduler; jobResources: SubappJobResourceGovernor; diagnostics: SubappDiagnostics; migrations: SubappStorageMigrations }) {
    this.#host = input.host
    this.#hostVersion = input.hostVersion
    this.#dataRoot = input.dataRoot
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
    this.diagnostics = input.diagnostics
    this.migrations = input.migrations
    this.#resizeListener = () => {
      if (this.#visibleInstallationId === undefined) return
      void this.runtimes.resizeUi(this.#visibleInstallationId, subappWorkspaceBounds(this.#host, this.#sidebarCollapsed)).catch(error => {
        console.error("[subapp] 调整工作区尺寸失败", error)
      })
    }
    this.#host.on("resize", this.#resizeListener)
  }

  static async open(input: { dataRoot: string; host: BrowserWindow; preload: string; buildWorker: string; workspaceRoot: string; model?: ModelRef; models?: Models | (() => Models); registry?: Registry<ToolRegistration>; hostVersion?: string; packageTrust?: SubappPackageTrustStore }): Promise<SubappPlatform> {
    installSubappProtocol()
    const installations = new SubappInstallationStore(input.dataRoot)
    const workspaceRoot = path.resolve(input.workspaceRoot)
    const workspaceId = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 24)
    const aiSessions = new SubappAiSessionManager({ dataRoot: path.join(input.dataRoot, "subapps"), models: input.models })
    const ai = input.model === undefined ? undefined : new SubappAiService({ sessions: aiSessions, governor: new SubappAiRunGovernor(), runner: createIsolatedHarnessRunner(aiSessions, input.model) })
    const jobResources = new SubappJobResourceGovernor()
    const diagnostics = new SubappDiagnostics(input.dataRoot)
    const migrations = new SubappStorageMigrations(input.dataRoot)
    const sdk = new SubappSdkBrokerDispatcher(input.dataRoot, { id: workspaceId, root: workspaceRoot }, ai === undefined ? undefined : async request => await ai.run({ installationId: request.installation.installationId, sessionName: request.sessionName, profile: request.profile, prompt: request.prompt, grantedCapabilities: request.installation.grant.capabilities }), usage => jobResources.charge(usage))
    const extensions = new SubappExtensionRegistry(input.registry ?? createPiRegistry(), createElectronSubappToolRpc())
    const jobs = new SubappJobScheduler({ dataRoot: input.dataRoot, executor: createElectronSubappJobExecutor() })
    const onUiClose = { current: undefined as ((installationId: string) => void) | undefined }
    const runtimes = new SubappRuntimeManager({
      installations,
      onStopped: installationId => extensions.uninstall(installationId),
      factory: new ElectronSubappRuntimeFactory({
        host: input.host,
        preload: input.preload,
        resolvePackage: async installation => await resolvePackage(input.dataRoot, installation),
        dispatcher: sdk,
        // 仅为本次授权 origin 移除 frame 限制；站点自己的 CSP / X-Frame-Options 仍会由 Chromium 执行。
        onServiceCrash: (installationId, message) => { void runtimes.fail(installationId, message) },
        onUiClose: installationId => onUiClose.current?.(installationId),
      }),
    })
    const candidates = new SubappInstallCandidateStore()
    const self = new SubappPlatform({
      host: input.host,
      hostVersion: input.hostVersion ?? "0.0.0",
      dataRoot: input.dataRoot,
      installations,
      runtimes: runtimes,
      candidates,
      builder: new SubappPackageBuilder({ dataRoot: input.dataRoot, worker: input.buildWorker, trust: input.packageTrust }),
      installer: new SubappInstaller({ candidates, installations }),
      sdk,
      aiSessions,
      extensions,
      jobs,
      jobResources,
      diagnostics,
      migrations,
    })
    onUiClose.current = installationId => {
      runtimes.hideUi(installationId)
      self.#visibleInstallationId = undefined
    }
    return self
  }

  /** Host candidate 驱动的升级：先兼容性门，再停旧 Runtime、推进 schema marker、重启新版本；任一步失败均 rollback package。 */
  async upgradeFromCandidate(input: { installationId: string; candidateId: string; trustedSenderId: number }): Promise<SubappInstallation> {
    const current = await this.installations.get(input.installationId)
    if (current === undefined) throw new SubappPackageError("installation 不存在。")
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    if (candidate.manifest.packageId !== current.packageId) throw new SubappPackageError("升级 candidate packageId 不匹配。")
    const currentManifest = await readPackageManifest(await resolvePackage(this.#dataRoot, current))
    const schema = await this.migrations.version(current.installationId)
    assertSubappUpgradeCompatibility({ current: currentManifest, next: candidate.manifest, hostVersion: this.#hostVersion, currentStorageSchemaVersion: schema })
    this.#candidates.consume(input.candidateId, input.trustedSenderId)
    await this.installations.beginUpgrade(current.installationId, { packageVersion: candidate.manifest.packageVersion, packageHash: candidate.packageHash })
    try {
      await this.runtimes.disable(current.installationId)
      if (candidate.manifest.storageSchemaVersion !== undefined) await this.migrations.migrate({ installationId: current.installationId, targetVersion: candidate.manifest.storageSchemaVersion, run: async () => {} })
      await this.runtimes.start(current.installationId)
      return (await this.installations.get(current.installationId)) ?? current
    } catch (error) {
      await this.installations.rollback(current.installationId)
      // rollback 恢复 package 引用后仍需经过 disabled → starting → ready，绝不让旧 bundle 直接在主进程恢复。
      await this.runtimes.disable(current.installationId)
      await this.runtimes.start(current.installationId)
      throw error
    }
  }

  async enqueueJob(installationId: string, input: Record<string, unknown> = {}) {
    const installation = await this.installations.get(installationId)
    if (installation?.state !== "ready") throw new SubappPackageError("仅 ready 的 Subapp 可以创建后台 Job。")
    return await this.jobs.enqueue({ installationId, trigger: "manual", input })
  }

  async buildInstallCandidate(input: { manifest: SubappPackageManifest; source: string; trustedSenderId: number; ttlMs?: number }): Promise<SubappInstallCandidate> {
    if (input.manifest.minimumHostVersion !== undefined && compareSemver(this.#hostVersion, input.manifest.minimumHostVersion) < 0) throw new SubappPackageError(`当前 Host ${this.#hostVersion} 低于 Subapp 最低版本 ${input.manifest.minimumHostVersion}。`)
    const published = await this.#builder.buildAndPublish(input.manifest, input.source)
    return this.#candidates.create({ packageHash: published.packageHash, trust: published.trust, manifest: input.manifest, trustedSenderId: input.trustedSenderId, ttlMs: input.ttlMs ?? 5 * 60_000 })
  }

  getInstallReview(input: { candidateId: string; trustedSenderId: number }): SubappInstallReview {
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    return { candidateId: candidate.candidateId, packageHash: candidate.packageHash, trust: candidate.trust, expiresAt: candidate.expiresAt, manifest: candidate.manifest }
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
  async openUi(installationId: string): Promise<void> {
    this.#visibleInstallationId = installationId
    await this.runtimes.showUi(installationId, subappWorkspaceBounds(this.#host, this.#sidebarCollapsed))
  }
  async reloadUi(installationId: string): Promise<void> {
    if (this.#visibleInstallationId !== installationId) return
    await this.runtimes.reloadUi(installationId)
  }
  closeUi(installationId: string): void {
    if (this.#visibleInstallationId === installationId) this.#visibleInstallationId = undefined
    this.runtimes.hideUi(installationId)
  }

  async setWorkspaceSidebarCollapsed(collapsed: boolean): Promise<void> {
    this.#sidebarCollapsed = collapsed
    if (this.#visibleInstallationId === undefined) return
    await this.runtimes.resizeUi(this.#visibleInstallationId, subappWorkspaceBounds(this.#host, collapsed))
  }

  /** 主窗口管理动作；停掉 UI / Service 并撤销运行时 Tool proxy，保留 installation 以便用户后续显式启用。 */
  async disableInstallation(installationId: string): Promise<void> {
    if (await this.installations.get(installationId) === undefined) throw new SubappPackageError("installation 不存在。")
    await this.runtimes.disable(installationId)
  }

  /** Job 运营面板只返回 metadata；不返回 input / progress message / 业务输出。 */
  async listJobs(installationId?: string): Promise<readonly SubappJobSummary[]> {
    return (await this.jobs.list({ installationId })).map(job => ({
      jobId: job.jobId,
      installationId: job.installationId,
      trigger: job.trigger,
      state: job.state,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      attempt: job.attempt,
      ...(job.progress === undefined ? {} : { progress: { current: job.progress.current, ...(job.progress.total === undefined ? {} : { total: job.progress.total }) } }),
      ...(job.error === undefined ? {} : { error: { code: job.error.code } }),
    }))
  }

  async cancelJob(jobId: string): Promise<void> {
    if (await this.jobs.get(jobId) === undefined) throw new SubappPackageError("Job 不存在。")
    await this.jobs.cancel(jobId)
  }

  async listDiagnostics(input: { kind: SubappDiagnosticKind; installationId?: string; limit?: number }): Promise<readonly SubappDiagnosticEvent[]> {
    return (await this.diagnostics.list(input)).map(event => ({
      at: event.at,
      installationId: event.installationId,
      ...(typeof event.state === "string" ? { state: event.state } : {}),
      ...(typeof event.operation === "string" ? { operation: event.operation } : {}),
      ...(typeof event.outcome === "string" ? { outcome: event.outcome } : {}),
    }))
  }

  async enableInstallation(installationId: string): Promise<void> {
    const installation = await this.installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    if (installation.state !== "disabled") throw new SubappPackageError("仅 disabled 的 installation 可以重新启用。")
    await this.runtimes.start(installationId)
  }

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
    await this.jobs.recover().catch(error => console.error("[subapp] Job 恢复失败", error))
    const installations = await this.installations.list()
    for (const installation of installations) {
      if (installation.state !== "ready") continue
      try {
        await this.installations.transition(installation.installationId, "disabled")
        await this.runtimes.start(installation.installationId)
      } catch (error) {
        // 一个 package 恢复失败不能拖垮整个 Host；该 installation 会由 RuntimeManager 收敛为 failed。
        console.error(`[subapp] 恢复 ${installation.packageId} 失败`, error)
      }
    }
  }

  async close(): Promise<void> {
    if (this.#resizeListener !== undefined) this.#host.removeListener("resize", this.#resizeListener)
    this.#resizeListener = undefined
    this.#visibleInstallationId = undefined
    await this.runtimes.stopAll()
    this.#extensions.close()
    await this.#sdk.close()
    await this.aiSessions.close()
  }
}

const compareSemver = (left: string, right: string): number => {
  const parse = (value: string): readonly number[] => value.split("-")[0]!.split(".").map(Number)
  const [a, b] = [parse(left), parse(right)]
  for (let index = 0; index < 3; index += 1) { const delta = (a[index] ?? 0) - (b[index] ?? 0); if (delta !== 0) return delta }
  return 0
}

const readPackageManifest = async (directory: string): Promise<SubappPackageManifest> =>
  JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8")) as SubappPackageManifest

const resolvePackage = async (dataRoot: string, installation: SubappInstallation): Promise<string> => {
  const root = path.join(path.resolve(dataRoot), "subapps", "packages", installation.packageId, "versions", installation.packageVersion)
  const hash = await readFile(path.join(root, ".package-hash"), "utf8").then(value => value.trim()).catch(() => undefined)
  if (hash === undefined || hash !== installation.packageHash)
    throw new SubappPackageError("installation 引用的不可变 package 不存在或内容 hash 不匹配。")
  return root
}
