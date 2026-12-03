import { createHash } from "node:crypto"
import path from "node:path"

import { session, type BrowserWindow } from "electron"
import type { ModelRef, Registry, ToolRegistration } from "@earendil-works/pi-durable"
import type { Models } from "@earendil-works/pi-ai"
import { createPiRegistry } from "@pi/core"
import type { SubappCapabilityName, SubappDiagnosticEvent, SubappDiagnosticKind, SubappInstallCandidate, SubappInstallReview, SubappInstallation, SubappJobSummary, SubappPackageManifest, SubappPackageSignature } from "@pi/shared-types"

import { createElectronSubappJobExecutor, createElectronSubappToolRpc, ElectronSubappRuntimeFactory, installSubappProtocol } from "./electron-runtime-adapter.ts"
import { SubappInstallationStore } from "./installation-store.ts"
import { SubappInstaller } from "./installer.ts"
import { SubappPackageBuilder } from "./package-builder.ts"
import { SubappInstallCandidateStore, SubappPackageError, verifySubappPackage } from "./package-store.ts"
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
import { SubappPackageTrustStore } from "./package-trust.ts"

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
  readonly #buildWorker: string
  readonly #prepareLocalBuild?: () => Promise<{ sign: (hash: string) => SubappPackageSignature; trust: SubappPackageTrustStore }>
  readonly #loadPackageTrust: () => Promise<SubappPackageTrustStore>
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
  #requestedInstallationId: string | undefined
  #uiGeneration = 0
  #uiOperation: Promise<void> = Promise.resolve()
  #sidebarCollapsed = false
  #resizeListener: (() => void) | undefined
  readonly #uninstalling = new Set<string>()
  readonly #installationOperations = new Map<string, Promise<void>>()
  readonly #crashedInstallations = new Set<string>()
  #closing = false

  private constructor(input: { host: BrowserWindow; hostVersion: string; dataRoot: string; buildWorker: string; prepareLocalBuild?: () => Promise<{ sign: (hash: string) => SubappPackageSignature; trust: SubappPackageTrustStore }>; loadPackageTrust: () => Promise<SubappPackageTrustStore>; installations: SubappInstallationStore; runtimes: SubappRuntimeManager; builder: SubappPackageBuilder; candidates: SubappInstallCandidateStore; installer: SubappInstaller; sdk: SubappSdkBrokerDispatcher; aiSessions: SubappAiSessionManager; extensions: SubappExtensionRegistry; jobs: SubappJobScheduler; jobResources: SubappJobResourceGovernor; diagnostics: SubappDiagnostics; migrations: SubappStorageMigrations }) {
    this.#host = input.host
    this.#hostVersion = input.hostVersion
    this.#dataRoot = input.dataRoot
    this.installations = input.installations
    this.runtimes = input.runtimes
    this.#builder = input.builder
    this.#buildWorker = input.buildWorker
    this.#prepareLocalBuild = input.prepareLocalBuild
    this.#loadPackageTrust = input.loadPackageTrust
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

  static async open(input: { dataRoot: string; host: BrowserWindow; preload: string; buildWorker: string; workspaceRoot: string; model?: ModelRef; models?: Models | (() => Models); registry?: Registry<ToolRegistration>; hostVersion?: string; packageTrust?: SubappPackageTrustStore; loadPackageTrust?: () => Promise<SubappPackageTrustStore>; prepareLocalBuild?: () => Promise<{ sign: (hash: string) => SubappPackageSignature; trust: SubappPackageTrustStore }> }): Promise<SubappPlatform> {
    installSubappProtocol()
    const installations = new SubappInstallationStore(input.dataRoot)
    const workspaceRoot = path.resolve(input.workspaceRoot)
    const workspaceId = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 24)
    const aiSessions = new SubappAiSessionManager({ dataRoot: path.join(input.dataRoot, "subapps"), models: input.models })
    const ai = input.model === undefined ? undefined : new SubappAiService({ sessions: aiSessions, governor: new SubappAiRunGovernor(), runner: createIsolatedHarnessRunner(aiSessions, input.model) })
    const jobResources = new SubappJobResourceGovernor()
    const diagnostics = new SubappDiagnostics(input.dataRoot)
    const migrations = new SubappStorageMigrations(input.dataRoot)
    const loadPackageTrust = input.loadPackageTrust ?? (async () => input.packageTrust ?? new SubappPackageTrustStore())
    const sdk = new SubappSdkBrokerDispatcher(input.dataRoot, { id: workspaceId, root: workspaceRoot }, ai === undefined ? undefined : async request => await ai.run({ installationId: request.installation.installationId, sessionName: request.sessionName, profile: request.profile, prompt: request.prompt, grantedCapabilities: request.installation.grant.capabilities, signal: request.signal }), usage => jobResources.charge(usage))
    const extensions = new SubappExtensionRegistry(input.registry ?? createPiRegistry(), createElectronSubappToolRpc())
    const jobs = new SubappJobScheduler({
      dataRoot: input.dataRoot,
      executor: createElectronSubappJobExecutor(),
      canExecute: async installationId => runtimes.status(installationId)?.service === "ready" && (await installations.get(installationId))?.state === "ready",
      onEvent: event => { if (["succeeded", "failed", "cancelled"].includes(event.state)) jobResources.releaseJob(event.jobId) },
    })
    const onUiClose = { current: undefined as ((installationId: string) => void) | undefined }
    const runtimes = new SubappRuntimeManager({
      installations,
      onStopped: installationId => extensions.uninstall(installationId),
      factory: new ElectronSubappRuntimeFactory({
        host: input.host,
        preload: input.preload,
        resolvePackage: async installation => (await resolvePackage(input.dataRoot, installation, await loadPackageTrust())).directory,
        dispatcher: sdk,
        // 只为获授权的子页面放宽嵌入限制，其余 CSP 仍由 Chromium 执行。
        onServiceCrash: (installationId, message, runtime) => {
          if (!runtimes.isCurrent(installationId, runtime) || self.#closing) return
          self.#crashedInstallations.add(installationId)
          jobs.pauseInstallation(installationId)
          void self.#withInstallationOperation(installationId, async () => await runtimes.fail(installationId, message, runtime))
            .catch(error => console.error("[subapp] Service 崩溃处理失败", error))
        },
        onUiClose: installationId => onUiClose.current?.(installationId),
      }),
    })
    const candidates = new SubappInstallCandidateStore()
    const self = new SubappPlatform({
      host: input.host,
      hostVersion: input.hostVersion ?? "0.0.0",
      dataRoot: input.dataRoot,
      buildWorker: input.buildWorker,
      prepareLocalBuild: input.prepareLocalBuild,
      loadPackageTrust,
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
    const platform = self
    onUiClose.current = installationId => {
      if (platform.#visibleInstallationId !== installationId) return
      platform.closeUi(installationId)
      if (!platform.#host.isDestroyed()) platform.#host.webContents.send("pi:subapps:ui-closed", installationId)
    }
    return platform
  }

  /** 数据迁移尚未实现时只允许兼容的升级；权限扩大必须重新确认。 */
  async upgradeFromCandidate(input: { installationId: string; candidateId: string; trustedSenderId: number }): Promise<SubappInstallation> {
    return await this.#withInstallationOperation(input.installationId, async () => await this.#upgradeFromCandidate(input))
  }

  async #upgradeFromCandidate(input: { installationId: string; candidateId: string; trustedSenderId: number }): Promise<SubappInstallation> {
    const current = await this.installations.get(input.installationId)
    if (current === undefined) throw new SubappPackageError("installation 不存在。")
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    if (candidate.manifest.packageId !== current.packageId) throw new SubappPackageError("升级 candidate packageId 不匹配。")
    const currentManifest = (await this.#resolvePackage(current)).manifest
    await this.#resolvePackage({ packageId: candidate.manifest.packageId, packageVersion: candidate.manifest.packageVersion, packageHash: candidate.packageHash })
    const schema = await this.migrations.version(current.installationId)
    assertSubappUpgradeCompatibility({ current: currentManifest, next: candidate.manifest, hostVersion: this.#hostVersion, currentStorageSchemaVersion: schema })
    const currentSchema = Math.max(schema, currentManifest.storageSchemaVersion ?? 0)
    const nextSchema = candidate.manifest.storageSchemaVersion ?? currentSchema
    if (nextSchema !== currentSchema) throw new SubappPackageError("此升级需要数据迁移；当前 Host 尚不支持实际迁移。")
    const previousRequests = new Map(currentManifest.capabilities.map(capability => [capability.name, capability]))
    for (const requested of candidate.manifest.capabilities) {
      const previous = previousRequests.get(requested.name)
      if (previous === undefined || (requested.scopes ?? []).some(scope => !(previous.scopes ?? []).includes(scope)))
        throw new SubappPackageError("升级新增或扩大了权限，需要用户重新确认。")
      if (requested.required && !current.grant.capabilities.includes(requested.name))
        throw new SubappPackageError("升级需要尚未授予的权限，需要用户重新确认。")
    }
    const requests = new Map(candidate.manifest.capabilities.map(capability => [capability.name, capability]))
    const grant = {
      ...current.grant,
      packageVersion: candidate.manifest.packageVersion,
      capabilities: current.grant.capabilities.filter(capability => requests.has(capability)),
      scopedCapabilities: current.grant.scopedCapabilities
        .filter(capability => requests.has(capability.name))
        .map(capability => ({ ...capability, scopes: capability.scopes.filter(scope => (requests.get(capability.name)?.scopes ?? []).includes(scope)) })),
    }
    await this.jobs.suspendInstallation(current.installationId)
    await this.runtimes.disable(current.installationId)
    let begun = false
    try {
      await this.installations.beginUpgrade(current.installationId, { packageVersion: candidate.manifest.packageVersion, packageHash: candidate.packageHash })
      begun = true
      this.#candidates.consume(input.candidateId, input.trustedSenderId)
      await this.runtimes.disable(current.installationId)
      await this.installations.updateGrant(current.installationId, grant)
      await this.#startInstallation(current.installationId)
      return (await this.installations.get(current.installationId)) ?? current
    } catch (error) {
      if (begun) {
        await this.installations.rollback(current.installationId)
        // rollback 恢复 package 引用后仍需经过 disabled → starting → ready。
        await this.runtimes.disable(current.installationId)
      }
      if (current.state === "ready") await this.#startInstallation(current.installationId)
      throw error
    }
  }

  async enqueueJob(installationId: string, input: Record<string, unknown> = {}) {
    return await this.#withInstallationOperation(installationId, async () => {
      const installation = await this.installations.get(installationId)
      if (installation?.state !== "ready") throw new SubappPackageError("仅 ready 的 Subapp 可以创建后台 Job。")
      return await this.jobs.enqueue({ installationId, trigger: "manual", input })
    })
  }

  async buildInstallCandidate(input: { manifest?: SubappPackageManifest; source: string; sourceBoundary?: string; trustedSenderId: number; ttlMs?: number }): Promise<SubappInstallCandidate> {
    const local = await this.#prepareLocalBuild?.()
    const builder = local === undefined ? this.#builder : new SubappPackageBuilder({ dataRoot: this.#dataRoot, worker: this.#buildWorker, sign: local.sign, trust: local.trust })
    const published = await builder.buildAndPublish(input.manifest, input.source, {
      sourceBoundary: input.sourceBoundary,
      validateManifest: manifest => {
        if (manifest.minimumHostVersion !== undefined && compareSemver(this.#hostVersion, manifest.minimumHostVersion) < 0) throw new SubappPackageError(`当前 Host ${this.#hostVersion} 低于 Subapp 最低版本 ${manifest.minimumHostVersion}。`)
      },
    })
    return this.#candidates.create({ packageHash: published.packageHash, trust: published.trust, manifest: published.manifest, trustedSenderId: input.trustedSenderId, ttlMs: input.ttlMs ?? 5 * 60_000 })
  }

  getInstallReview(input: { candidateId: string; trustedSenderId: number }): SubappInstallReview {
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    return { candidateId: candidate.candidateId, packageHash: candidate.packageHash, trust: candidate.trust, expiresAt: candidate.expiresAt, manifest: candidate.manifest }
  }

  async confirmInstall(input: { candidateId: string; trustedSenderId: number; grantedCapabilities: readonly SubappCapabilityName[] }): Promise<SubappInstallation> {
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    await this.#resolvePackage({ packageId: candidate.manifest.packageId, packageVersion: candidate.manifest.packageVersion, packageHash: candidate.packageHash })
    const installation = await this.#installer.confirm(input)
    await this.#startInstallation(installation.installationId)
    return (await this.installations.get(installation.installationId)) ?? installation
  }

  /** 只由 Host 计算并控制 Subapp UI 的位置；可信主窗口不能指定原始 bounds。 */
  async listInstallations(): Promise<readonly SubappInstallation[]> { return await this.installations.list() }
  async openUi(installationId: string): Promise<void> {
    const generation = ++this.#uiGeneration
    this.#requestedInstallationId = installationId
    const operation = this.#uiOperation.then(async () => {
      if (generation !== this.#uiGeneration) return
      const previous = this.#visibleInstallationId
      if (previous !== undefined && previous !== installationId) {
        this.runtimes.hideUi(previous)
        this.#visibleInstallationId = undefined
      }
      await this.runtimes.showUi(installationId, subappWorkspaceBounds(this.#host, this.#sidebarCollapsed))
      if (generation !== this.#uiGeneration) {
        this.runtimes.hideUi(installationId)
        return
      }
      this.#visibleInstallationId = installationId
    })
    this.#uiOperation = operation.catch(() => {})
    await operation
  }
  async reloadUi(installationId: string): Promise<void> {
    if (this.#visibleInstallationId !== installationId) return
    await this.runtimes.reloadUi(installationId)
  }
  closeUi(installationId: string): void {
    if (this.#requestedInstallationId === installationId) {
      this.#uiGeneration += 1
      this.#requestedInstallationId = undefined
    }
    if (this.#visibleInstallationId === installationId) this.#visibleInstallationId = undefined
    this.runtimes.hideUi(installationId)
  }

  closeActiveUi(): void {
    this.#uiGeneration += 1
    this.#requestedInstallationId = undefined
    if (this.#visibleInstallationId !== undefined) this.closeUi(this.#visibleInstallationId)
  }

  async setWorkspaceSidebarCollapsed(collapsed: boolean): Promise<void> {
    this.#sidebarCollapsed = collapsed
    if (this.#visibleInstallationId === undefined) return
    await this.runtimes.resizeUi(this.#visibleInstallationId, subappWorkspaceBounds(this.#host, collapsed))
  }

  /** 主窗口管理动作；停掉 UI / Service 并撤销运行时 Tool proxy，保留 installation 以便用户后续显式启用。 */
  async disableInstallation(installationId: string): Promise<void> {
    await this.#withInstallationOperation(installationId, async () => {
      if (await this.installations.get(installationId) === undefined) throw new SubappPackageError("installation 不存在。")
      this.closeUi(installationId)
      await this.jobs.suspendInstallation(installationId)
      await this.runtimes.disable(installationId)
    })
  }

  /** 停止实例并删除其数据、任务和独立登录态；不可变安装包可能被其他实例引用。 */
  async uninstallInstallation(installationId: string): Promise<void> {
    await this.#withInstallationOperation(installationId, async () => await this.#uninstallInstallation(installationId))
  }

  async #uninstallInstallation(installationId: string): Promise<void> {
    if (this.#uninstalling.has(installationId)) throw new SubappPackageError("该应用正在卸载。")
    this.#uninstalling.add(installationId)
    try {
      const installation = await this.installations.get(installationId)
      if (installation === undefined) throw new SubappPackageError("installation 不存在。")
      if (!["ready", "disabled", "failed", "installed", "removing"].includes(installation.state)) throw new SubappPackageError("应用正在启动或升级，请稍后再卸载。")
      this.closeUi(installationId)
      await this.jobs.suspendInstallation(installationId)
      if (installation.state !== "removing") {
        await this.runtimes.disable(installationId)
        await this.installations.transition(installationId, "removing")
      }
      await this.jobs.removeInstallation(installationId)
      this.jobResources.removeInstallation(installationId)
      await this.aiSessions.closeInstallation(installationId)
      await this.#sdk.closeInstallation(installationId)
      const isolatedSession = session.fromPartition(`persist:subapp-${installationId}`)
      await isolatedSession.clearStorageData()
      await isolatedSession.clearCache()
      const serviceSession = session.fromPartition(`subapp-rpc-${installationId}`)
      await serviceSession.clearStorageData()
      await serviceSession.clearCache()
      await this.installations.removeMetadata(installationId)
      this.#crashedInstallations.delete(installationId)
    } finally {
      this.#uninstalling.delete(installationId)
    }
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
    await this.#withInstallationOperation(installationId, async () => {
      const installation = await this.installations.get(installationId)
      if (installation === undefined) throw new SubappPackageError("installation 不存在。")
      if (installation.state !== "disabled" && installation.state !== "failed") throw new SubappPackageError("仅已停用或启动失败的应用可以重新启用。")
      await this.#startInstallation(installationId)
    })
  }

  /** Host / 用户撤销 grant 时立即停 Runtime 并卸载所有主对话 Tool Proxy；不允许在旧 Runtime 内热降权。 */
  async revokeCapabilities(installationId: string, capabilities: readonly SubappCapabilityName[]): Promise<SubappInstallation> {
    return await this.#withInstallationOperation(installationId, async () => await this.#revokeCapabilities(installationId, capabilities))
  }

  async #revokeCapabilities(installationId: string, capabilities: readonly SubappCapabilityName[]): Promise<SubappInstallation> {
    const installation = await this.installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    const revoked = new Set(capabilities)
    const grant = {
      ...installation.grant,
      capabilities: installation.grant.capabilities.filter(capability => !revoked.has(capability)),
      scopedCapabilities: installation.grant.scopedCapabilities.filter(capability => !revoked.has(capability.name)),
    }
    this.closeUi(installationId)
    await this.jobs.suspendInstallation(installationId)
    await this.runtimes.disable(installationId)
    await this.installations.updateGrant(installationId, grant)
    return (await this.installations.get(installationId)) ?? installation
  }

  /** 应用重启后只恢复此前 ready 的 installation；缺 package 或启动失败保持 failed，不回退到主进程执行。 */
  async restore(): Promise<void> {
    const installations = await this.installations.list()
    for (const installation of installations) {
      if (installation.state !== "ready") continue
      try {
        await this.installations.transition(installation.installationId, "disabled")
        await this.#startInstallation(installation.installationId, { resumeJobs: false })
      } catch (error) {
        // 一个 package 恢复失败不能拖垮整个 Host；该 installation 会由 RuntimeManager 收敛为 failed。
        console.error(`[subapp] 恢复 ${installation.packageId} 失败`, error)
      }
    }
    await this.jobs.recover().catch(error => console.error("[subapp] Job 恢复失败", error))
  }

  async close(): Promise<void> {
    this.#closing = true
    this.jobs.beginShutdown()
    if (this.#resizeListener !== undefined) this.#host.removeListener("resize", this.#resizeListener)
    this.#resizeListener = undefined
    this.closeActiveUi()
    await this.#uiOperation
    await Promise.allSettled([...this.#installationOperations.values()])
    await this.runtimes.stopAll()
    await this.jobs.waitForRunning()
    this.#extensions.close()
    await this.#sdk.close()
    await this.aiSessions.close()
  }

  async #startInstallation(installationId: string, options: { resumeJobs?: boolean } = {}): Promise<void> {
    const installation = await this.installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    try {
      this.#crashedInstallations.delete(installationId)
      await this.runtimes.start(installationId)
      const manifest = (await this.#resolvePackage(installation)).manifest
      this.#extensions.install({ packageId: installation.packageId, installationId, extension: manifest.extension, grant: installation.grant })
      if (this.#crashedInstallations.has(installationId)) throw new SubappPackageError("Subapp Service 在启动期间崩溃。")
      this.jobs.resumeInstallation(installationId)
      if (options.resumeJobs !== false) void this.jobs.drain().catch(error => console.error("[subapp] Job 调度失败", error))
    } catch (error) {
      await this.runtimes.fail(installationId, error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  async #resolvePackage(reference: { packageId: string; packageVersion: string; packageHash: string }): Promise<{ directory: string; manifest: SubappPackageManifest }> {
    return await resolvePackage(this.#dataRoot, reference, await this.#loadPackageTrust())
  }

  async #withInstallationOperation<T>(installationId: string, operation: () => Promise<T>): Promise<T> {
    if (this.#closing) throw new SubappPackageError("Subapp Host 正在关闭。")
    const previous = this.#installationOperations.get(installationId) ?? Promise.resolve()
    const current = previous.then(operation)
    const settled = current.then(() => {}, () => {})
    this.#installationOperations.set(installationId, settled)
    try { return await current }
    finally { if (this.#installationOperations.get(installationId) === settled) this.#installationOperations.delete(installationId) }
  }
}

const compareSemver = (left: string, right: string): number => {
  const parse = (value: string): readonly number[] => value.split("-")[0]!.split(".").map(Number)
  const [a, b] = [parse(left), parse(right)]
  for (let index = 0; index < 3; index += 1) { const delta = (a[index] ?? 0) - (b[index] ?? 0); if (delta !== 0) return delta }
  return 0
}

const resolvePackage = async (dataRoot: string, reference: { packageId: string; packageVersion: string; packageHash: string }, trust: SubappPackageTrustStore): Promise<{ directory: string; manifest: SubappPackageManifest }> => {
  const directory = path.join(path.resolve(dataRoot), "subapps", "packages", reference.packageId, "versions", reference.packageVersion)
  const { manifest } = await verifySubappPackage(directory, reference, trust)
  return { directory, manifest }
}
