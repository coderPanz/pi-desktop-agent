import { createHash, createHmac, randomBytes } from "node:crypto"
import path from "node:path"

import { dialog, session, type BrowserWindow } from "electron"
import type { ModelRef, Registry, ToolRegistration } from "@earendil-works/pi-durable"
import type { Models } from "@earendil-works/pi-ai"
import { createPiRegistry } from "@pi/core"
import type { SubappCapabilityName, SubappDiagnosticEvent, SubappDiagnosticKind, SubappInstallCandidate, SubappInstallReview, SubappInstallation, SubappJobSummary, SubappPackageManifest, SubappPackageSignature, SubappUpgradeConfirmation } from "@pi/shared-types"

import { createElectronSubappJobExecutor, createElectronSubappToolRpc, ElectronSubappRuntimeFactory, installSubappProtocol, runSubappRuntimeDiagnostic, type SubappRuntimeDiagnosticAiFixture, type SubappRuntimeDiagnosticCase, type SubappRuntimeDiagnosticNetworkFixture, type SubappRuntimeDiagnosticResult, type SubappRuntimeDiagnosticUiStep } from "./electron-runtime-adapter.ts"
import { SubappInstallationStore } from "./installation-store.ts"
import type { StoredInstallation } from "./installation-store.ts"
import { createReviewedGrant, SubappInstaller } from "./installer.ts"
import { SubappPackageBuilder } from "./package-builder.ts"
import { SubappInstallCandidateStore, SubappPackageError, verifySubappPackage } from "./package-store.ts"
import { SubappRuntimeManager } from "./runtime-manager.ts"
import { SubappSdkBrokerDispatcher } from "./sdk-dispatcher.ts"
import { SubappAiSessionManager } from "./ai-session-manager.ts"
import { SubappAiRunGovernor } from "./ai-run-governor.ts"
import { SubappAiWorkspaceWriter } from "./ai-workspace-writer.ts"
import { SubappAiCommandRunner } from "./ai-command-runner.ts"
import { createIsolatedHarnessRunner, SubappAiService } from "./ai-service.ts"
import { SubappExtensionRegistry } from "./extension-registry.ts"
import { SubappJobScheduler } from "./job-scheduler.ts"
import { SubappJobResourceGovernor } from "./job-resource-governor.ts"
import { SubappDiagnostics } from "./diagnostics.ts"
import { SubappStorageMigrations } from "./storage-migrations.ts"
import { SubappStorageUpgrade } from "./storage-upgrade.ts"
import { migrationCapabilities, migrationSteps } from "./migration-plan.ts"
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
  readonly #aiRunnerConfigured: boolean
  readonly #prepareLocalBuild?: () => Promise<{ sign: (hash: string) => SubappPackageSignature; trust: SubappPackageTrustStore }>
  readonly #rotateLocalSigning?: () => Promise<void>
  readonly #loadPackageTrust: () => Promise<SubappPackageTrustStore>
  readonly #candidates: SubappInstallCandidateStore
  readonly #reviewSecret = randomBytes(32)
  readonly #installer: SubappInstaller
  readonly #sdk: SubappSdkBrokerDispatcher
  readonly aiSessions: SubappAiSessionManager
  readonly #extensions: SubappExtensionRegistry
  readonly #host: BrowserWindow
  readonly #preload: string
  readonly #hostVersion: string
  readonly #dataRoot: string
  readonly jobs: SubappJobScheduler
  readonly jobResources: SubappJobResourceGovernor
  readonly diagnostics: SubappDiagnostics
  readonly migrations: SubappStorageMigrations
  readonly #storageUpgrade: SubappStorageUpgrade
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
  #restoring = false

  private constructor(input: { host: BrowserWindow; preload: string; hostVersion: string; dataRoot: string; buildWorker: string; aiRunnerConfigured: boolean; prepareLocalBuild?: () => Promise<{ sign: (hash: string) => SubappPackageSignature; trust: SubappPackageTrustStore }>; rotateLocalSigning?: () => Promise<void>; loadPackageTrust: () => Promise<SubappPackageTrustStore>; installations: SubappInstallationStore; runtimes: SubappRuntimeManager; builder: SubappPackageBuilder; candidates: SubappInstallCandidateStore; installer: SubappInstaller; sdk: SubappSdkBrokerDispatcher; aiSessions: SubappAiSessionManager; extensions: SubappExtensionRegistry; jobs: SubappJobScheduler; jobResources: SubappJobResourceGovernor; diagnostics: SubappDiagnostics; migrations: SubappStorageMigrations }) {
    this.#host = input.host
    this.#preload = input.preload
    this.#hostVersion = input.hostVersion
    this.#dataRoot = input.dataRoot
    this.installations = input.installations
    this.runtimes = input.runtimes
    this.#builder = input.builder
    this.#buildWorker = input.buildWorker
    this.#aiRunnerConfigured = input.aiRunnerConfigured
    this.#prepareLocalBuild = input.prepareLocalBuild
    this.#rotateLocalSigning = input.rotateLocalSigning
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
    this.#storageUpgrade = new SubappStorageUpgrade(input.dataRoot, input.migrations)
    this.#resizeListener = () => {
      if (this.#visibleInstallationId === undefined) return
      void this.runtimes.resizeUi(this.#visibleInstallationId, subappWorkspaceBounds(this.#host, this.#sidebarCollapsed)).catch(error => {
        console.error("[subapp] 调整工作区尺寸失败", error)
      })
    }
    this.#host.on("resize", this.#resizeListener)
  }

  static async open(input: { dataRoot: string; host: BrowserWindow; preload: string; buildWorker: string; workspaceRoot: string; model?: ModelRef; models?: Models | (() => Models); registry?: Registry<ToolRegistration>; hostVersion?: string; packageTrust?: SubappPackageTrustStore; loadPackageTrust?: () => Promise<SubappPackageTrustStore>; prepareLocalBuild?: () => Promise<{ sign: (hash: string) => SubappPackageSignature; trust: SubappPackageTrustStore }>; rotateLocalSigning?: () => Promise<void> }): Promise<SubappPlatform> {
    installSubappProtocol()
    const installations = new SubappInstallationStore(input.dataRoot)
    const workspaceRoot = path.resolve(input.workspaceRoot)
    const workspaceId = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 24)
    const aiSessions = new SubappAiSessionManager({ dataRoot: path.join(input.dataRoot, "subapps"), models: input.models })
    const ai = input.model === undefined ? undefined : new SubappAiService({ sessions: aiSessions, governor: new SubappAiRunGovernor(), runner: createIsolatedHarnessRunner(aiSessions, input.model) })
    const jobResources = new SubappJobResourceGovernor({}, { dataRoot: input.dataRoot })
    const diagnostics = new SubappDiagnostics(input.dataRoot)
    const migrations = new SubappStorageMigrations(input.dataRoot)
    const loadPackageTrust = input.loadPackageTrust ?? (async () => input.packageTrust ?? new SubappPackageTrustStore())
    const extensions = new SubappExtensionRegistry(input.registry ?? createPiRegistry(), createElectronSubappToolRpc())
    const jobs: SubappJobScheduler = new SubappJobScheduler({
      dataRoot: input.dataRoot,
      executor: createElectronSubappJobExecutor(),
      canExecute: async (installationId, job): Promise<boolean> => {
        const installation = await installations.get(installationId)
        return !self.#restoring && runtimes.status(installationId)?.service === "ready" && installation?.state === "ready" && installation.upgrade === undefined && installation.recovery === undefined && (job.origin !== "subapp" || installation.grant.capabilities.includes("jobs.manage")) && (job.idempotencyNamespace !== "outbox" || (installation.grant.capabilities.includes("storage.records") && sdk.canRunTransactionalEvent(installationId, job)))
      },
      canDelete: async job => await sdk.canDeleteJob(job),
      onEvent: event => { if (["succeeded", "failed", "cancelled"].includes(event.state)) jobResources.releaseJob(event.jobId, event.occurrenceId) },
      onOccurrenceFinished: event => { jobResources.releaseJob(event.jobId, event.occurrenceId) },
    })
    const workspaceWriter = new SubappAiWorkspaceWriter({ workspaceRoot, workspaceId, dataRoot: input.dataRoot, buildWorker: input.buildWorker, confirm: async request => {
      const stillValid = (): boolean => !request.signal.aborted && !input.host.isDestroyed() && !self.#closing && !self.#installationOperations.has(request.installation.installationId)
      const authorized = async (): Promise<boolean> => {
        if (!stillValid()) return false
        const current = await installations.get(request.installation.installationId)
        const names = request.expected === undefined ? ["workspace.write" as const] : ["workspace.read" as const, "workspace.write" as const]
        return stillValid() && current?.state === "ready" && current.packageHash === request.installation.packageHash && current.grant.capabilities.includes("ai.run") && names.every(name => {
          const original = request.installation.grant.scopedCapabilities.find(capability => capability.name === name)
          const scope = current.grant.scopedCapabilities.find(capability => capability.name === name)
          return current.grant.capabilities.includes(name) && original !== undefined && scope !== undefined && original.scopes.every(value => scope.scopes.includes(value)) && scope.scopes.every(value => original.scopes.includes(value))
        })
      }
      if (!await authorized()) return undefined
      const replacing = request.expected !== undefined
      const result = await dialog.showMessageBox(input.host, {
        type: "warning", title: replacing ? "确认替换工作区文件" : "确认创建工作区文件", message: `${request.installation.packageId} 的 AI 请求${replacing ? "替换现有文件" : "创建新文件"}`,
        detail: replacing ? `路径：${request.relativePath}\n旧内容 SHA-256：${request.expectedHash}\n新内容 SHA-256：${request.contentHash}\n\n旧内容：\n${request.expected}\n\n新内容：\n${request.content}\n\n取消或中断时请检查文件；可能残留临时文件。` : `路径：${request.relativePath}\nSHA-256：${request.contentHash}\n\n文件内容：\n${request.content}\n\n只允许创建新文件，取消或中断时可能留下不完整文件。`,
        buttons: ["取消", replacing ? "替换文件" : "创建文件"], defaultId: 0, cancelId: 0, noLink: true, signal: request.signal,
      })
      return result.response === 1 && await authorized() ? { revalidate: authorized, stillValid } : undefined
    } })
    const commandRunner = new SubappAiCommandRunner({ workspaceRoot, workspaceId, dataRoot: input.dataRoot, confirm: async request => {
      const stillValid = (): boolean => !request.signal.aborted && !input.host.isDestroyed() && !self.#closing && !self.#installationOperations.has(request.installation.installationId)
      const authorized = async (): Promise<boolean> => {
        if (!stillValid()) return false
        const current = await installations.get(request.installation.installationId)
        const names = request.kind === "read-only" ? ["command.run" as const, "workspace.read" as const] : ["command.run" as const]
        return stillValid() && current?.state === "ready" && current.packageHash === request.installation.packageHash && current.grant.capabilities.includes("ai.run") && names.every(name => {
          const original = request.installation.grant.scopedCapabilities.find(capability => capability.name === name)
          const scope = current.grant.scopedCapabilities.find(capability => capability.name === name)
          return current.grant.capabilities.includes(name) && original !== undefined && scope !== undefined && original.scopes.every(value => scope.scopes.includes(value)) && scope.scopes.every(value => original.scopes.includes(value))
        })
      }
      if (!await authorized()) return undefined
      const result = await dialog.showMessageBox(input.host, {
        type: "warning", title: request.kind === "git-status" ? "确认读取 Git 状态" : "确认执行只读命令", message: `${request.installation.packageId} 的 AI 请求${request.kind === "git-status" ? "读取工作区 Git 状态" : "运行只读系统命令"}`,
        detail: request.kind === "git-status" ? "执行只读 Git 状态命令，结果会提供给该应用的 AI 会话。只检查已跟踪文件，命令不能联网。" : `程序：${request.program}\n参数（JSON）：${JSON.stringify(request.args)}\n\n输出会提供给该应用的 AI 会话。命令可读取获授权工作区范围和运行所需系统目录，不能联网或写入文件。`,
        buttons: ["取消", "允许本次读取"], defaultId: 0, cancelId: 0, noLink: true, signal: request.signal,
      })
      return result.response === 1 && await authorized() ? { revalidate: authorized, stillValid } : undefined
    } })
    const sdk: SubappSdkBrokerDispatcher = new SubappSdkBrokerDispatcher(input.dataRoot, { id: workspaceId, root: workspaceRoot }, ai === undefined ? undefined : async request => await ai.run({ installationId: request.installation.installationId, sessionName: request.sessionName, profile: request.profile, prompt: request.prompt, grantedCapabilities: request.installation.grant.capabilities, signal: request.signal, readWorkspace: async (filePath, signal) => {
      const result = await sdk.dispatch({ installation: request.installation, source: "service", request: { operation: "workspace.read", payload: { path: filePath } }, signal, jobId: request.jobId, occurrenceId: request.occurrenceId })
      if (typeof result !== "string") throw new SubappPackageError("工作区读取结果无效。")
      return result
    }, writeWorkspace: async (filePath, content, signal) => {
      await workspaceWriter.write({ installation: request.installation, relativePath: filePath, content, signal })
    }, replaceWorkspace: async (filePath, expected, content, signal) => {
      await workspaceWriter.replace({ installation: request.installation, relativePath: filePath, expected, content, signal })
    }, gitStatus: async signal => {
      return await commandRunner.gitStatus({ installation: request.installation, signal })
    }, runReadOnlyCommand: async (program, args, signal) => {
      return await commandRunner.runReadOnly({ installation: request.installation, program, args, signal })
    }, fetchNetwork: async (url, signal) => {
      const result = await sdk.dispatch({ installation: request.installation, source: "service", request: { operation: "network.fetch", payload: { url, method: "GET" } }, signal, jobId: request.jobId, occurrenceId: request.occurrenceId })
      if (typeof result !== "object" || result === null || typeof (result as { status?: unknown }).status !== "number" || typeof (result as { body?: unknown }).body !== "string") throw new SubappPackageError("网络读取结果无效。")
      return result as { status: number; body: string }
    } }), usage => jobResources.charge(usage), {
      scheduler: jobs,
      canEnqueue: async (installationId): Promise<boolean> => {
        const installation = await installations.get(installationId)
        return installation?.state === "ready" && installation.upgrade === undefined && installation.recovery === undefined && runtimes.status(installationId)?.service === "ready"
      },
      canDeliver: async (installationId): Promise<boolean> => {
        const installation = await installations.get(installationId)
        return !self.#restoring && installation?.state === "ready" && installation.upgrade === undefined && installation.recovery === undefined && runtimes.status(installationId)?.service === "ready" && installation.grant.capabilities.includes("jobs.manage") && installation.grant.capabilities.includes("storage.records")
      },
    }, (jobId, occurrenceId) => jobResources.beginJobRequest(jobId, occurrenceId), async request => {
      const stillValid = (): boolean => !request.signal.aborted && !input.host.isDestroyed() && !self.#closing && !self.#installationOperations.has(request.installation.installationId)
      const authorized = async (): Promise<boolean> => {
        if (!stillValid()) return false
        const current = await installations.get(request.installation.installationId)
        const scope = current?.grant.scopedCapabilities.find(capability => capability.name === "network.fetch")
        return stillValid() && current?.state === "ready" && current.packageHash === request.installation.packageHash
          && current.grant.capabilities.includes("network.fetch") && scope !== undefined
          && scope.scopes.includes(`host:${request.url.hostname.toLowerCase()}`) && scope.scopes.includes(`method:${request.method}`)
      }
      if (!await authorized()) return undefined
      const displayUrl = new URL(request.url.href)
      displayUrl.hash = ""
      const result = await dialog.showMessageBox(input.host, {
        type: "warning", title: "确认应用网络操作",
        message: `${request.installation.packageId} 请求执行 ${request.method} 操作`,
        detail: `来源：${request.jobId === undefined ? request.source === "ui" ? "应用界面" : "应用服务" : "后台任务"}\n地址：${displayUrl.href}\n地址可能包含敏感参数。此确认仅允许本次请求。`,
        buttons: ["取消", "允许本次操作"], defaultId: 0, cancelId: 0, noLink: true, signal: request.signal,
      })
      return result.response === 1 && await authorized() ? { revalidate: authorized, stillValid } : undefined
    })
    const onUiClose = { current: undefined as ((installationId: string) => void) | undefined }
    const runtimes: SubappRuntimeManager = new SubappRuntimeManager({
      installations,
      onStopped: installationId => extensions.uninstall(installationId),
      factory: new ElectronSubappRuntimeFactory({
        host: input.host,
        preload: input.preload,
        resolvePackage: async installation => await resolvePackage(input.dataRoot, installation, await loadPackageTrust()),
        dispatcher: sdk,
        // 只为获授权的子页面放宽嵌入限制，其余 CSP 仍由 Chromium 执行。
        onServiceCrash: (installationId, message, runtime) => {
          if (!runtimes.isCurrent(installationId, runtime) || self.#closing) return
          self.#crashedInstallations.add(installationId)
          jobs.pauseInstallation(installationId)
          const wasVisible = self.#visibleInstallationId === installationId
          try {
            self.closeUi(installationId)
            if (wasVisible && !self.#host.isDestroyed()) self.#host.webContents.send("pi:subapps:ui-closed", installationId)
          } catch (error) {
            console.error("[subapp] Service 崩溃后关闭界面失败", error)
          }
          void self.#withInstallationOperation(installationId, async () => await runtimes.fail(installationId, message, runtime))
            .catch(error => console.error("[subapp] Service 崩溃处理失败", error))
        },
        onUiClose: installationId => onUiClose.current?.(installationId),
      }),
    })
    const candidates = new SubappInstallCandidateStore()
    const self = new SubappPlatform({
      host: input.host,
      preload: input.preload,
      hostVersion: input.hostVersion ?? "0.0.0",
      dataRoot: input.dataRoot,
      buildWorker: input.buildWorker,
      aiRunnerConfigured: ai !== undefined,
      prepareLocalBuild: input.prepareLocalBuild,
      rotateLocalSigning: input.rotateLocalSigning,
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

  /** 权限扩大必须重新确认，数据变化只使用 Host 支持的声明式迁移。 */
  async upgradeFromCandidate(input: { installationId: string; candidateId: string; trustedSenderId: number }): Promise<SubappInstallation> {
    return await this.#withInstallationOperation(input.installationId, async () => await this.#upgradeFromCandidate(input))
  }

  async confirmUpgrade(input: SubappUpgradeConfirmation & { trustedSenderId: number }): Promise<SubappInstallation> {
    return await this.#withInstallationOperation(input.installationId, async () => await this.#upgradeFromCandidate(input))
  }

  async #upgradeFromCandidate(input: { installationId: string; candidateId: string; trustedSenderId: number; reviewToken?: string; grantedCapabilities?: readonly SubappCapabilityName[] }): Promise<SubappInstallation> {
    const current = await this.installations.get(input.installationId)
    if (current === undefined) throw new SubappPackageError("installation 不存在。")
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    if (candidate.manifest.packageId !== current.packageId) throw new SubappPackageError("升级 candidate packageId 不匹配。")
    if ((current.state !== "ready" && current.state !== "disabled") || current.upgrade !== undefined || current.recovery !== undefined) throw new SubappPackageError("当前安装状态不允许升级。")
    if ((input.reviewToken === undefined) !== (input.grantedCapabilities === undefined)) throw new SubappPackageError("升级审核参数不完整。")
    const currentManifest = (await this.#resolvePackage(current)).manifest
    await this.#resolvePackage({ packageId: candidate.manifest.packageId, packageVersion: candidate.manifest.packageVersion, packageHash: candidate.packageHash })
    const schema = await this.migrations.version(current.installationId)
    if (input.reviewToken !== undefined && input.reviewToken !== this.#upgradeReviewToken(candidate, current, schema)) throw new SubappPackageError("安装状态、授权或数据版本已改变，请重新审核升级。")
    assertSubappUpgradeCompatibility({ current: currentManifest, next: candidate.manifest, hostVersion: this.#hostVersion, currentStorageSchemaVersion: schema })
    const currentSchema = Math.max(schema, currentManifest.storageSchemaVersion ?? 0)
    const nextSchema = candidate.manifest.storageSchemaVersion ?? currentSchema
    if (nextSchema < currentSchema) throw new SubappPackageError("升级 package 的 storage schema 不能低于当前版本。")
    if (nextSchema === currentSchema && JSON.stringify(currentManifest.recordModels ?? []) !== JSON.stringify(candidate.manifest.recordModels ?? [])) throw new SubappPackageError("记录模型变化必须提高 schema 版本并声明迁移。")
    let steps: ReturnType<typeof migrationSteps> = []
    if (nextSchema > currentSchema) {
      try { steps = migrationSteps(candidate.manifest.storageMigrations ?? [], currentSchema, nextSchema) }
      catch (error) { throw new SubappPackageError(error instanceof Error ? error.message : "缺少数据迁移。") }
    }
    if (input.reviewToken === undefined) {
      if (nextSchema > currentSchema) throw new SubappPackageError("数据迁移需要用户审核并确认升级。")
      if (currentManifest.formatVersion !== 1 && candidate.manifest.formatVersion === 1)
        throw new SubappPackageError("升级会允许 UI 直接写入存储，需要用户重新确认。")
      const previousRequests = new Map(currentManifest.capabilities.map(capability => [capability.name, capability]))
      for (const requested of candidate.manifest.capabilities) {
        const previous = previousRequests.get(requested.name)
        if (previous === undefined || (requested.scopes ?? []).some(scope => !(previous.scopes ?? []).includes(scope)))
          throw new SubappPackageError("升级新增或扩大了权限，需要用户重新确认。")
        if (requested.required && !current.grant.capabilities.includes(requested.name))
          throw new SubappPackageError("升级需要尚未授予的权限，需要用户重新确认。")
      }
    }
    const requests = new Map(candidate.manifest.capabilities.map(capability => [capability.name, capability]))
    const grant = input.reviewToken !== undefined && input.grantedCapabilities !== undefined
      ? createReviewedGrant(candidate.manifest, current.installationId, input.grantedCapabilities)
      : {
      ...current.grant,
      packageVersion: candidate.manifest.packageVersion,
      capabilities: current.grant.capabilities.filter(capability => requests.has(capability)),
      scopedCapabilities: current.grant.scopedCapabilities
        .filter(capability => requests.has(capability.name))
        .map(capability => ({ ...capability, scopes: capability.scopes.filter(scope => (requests.get(capability.name)?.scopes ?? []).includes(scope)) })),
      }
    if (nextSchema > currentSchema) {
      const required = new Set(migrationCapabilities(steps))
      if ((candidate.manifest.recordModels?.length ?? 0) > 0) required.add("storage.records")
      for (const capability of required) if (!grant.capabilities.includes(capability)) throw new SubappPackageError(`数据迁移需要授予 ${capability}。`)
      if (required.size === 0 && !grant.capabilities.some(capability => capability === "storage.records" || capability === "storage.kv")) throw new SubappPackageError("数据迁移需要授予存储能力。")
    }
    // 候选只能被一个安装操作使用；完成全部校验后，在停止 Runtime 前同步消费。
    this.#candidates.consume(input.candidateId, input.trustedSenderId)
    await this.#storageUpgrade.complete(current.installationId, currentSchema)
    await this.installations.prepareUpgrade(current.installationId, currentSchema, schema, Date.now(), nextSchema > currentSchema ? nextSchema : undefined)
    try {
      const wasVisible = this.#visibleInstallationId === current.installationId
      this.closeUi(current.installationId)
      if (wasVisible && !this.#host.isDestroyed()) this.#host.webContents.send("pi:subapps:ui-closed", current.installationId)
      await this.jobs.suspendInstallation(current.installationId)
      await this.runtimes.disable(current.installationId)
      await this.installations.beginUpgrade(current.installationId, { packageVersion: candidate.manifest.packageVersion, packageHash: candidate.packageHash, grant })
      await this.runtimes.disable(current.installationId)
      if (nextSchema > currentSchema) {
        await this.#sdk.closeInstallation(current.installationId)
        await this.#storageUpgrade.apply({ installationId: current.installationId, from: currentSchema, to: nextSchema, markerVersion: schema, steps, models: candidate.manifest.recordModels ?? [] })
      }
      await this.installations.startUpgrade(current.installationId)
      await this.#startInstallation(current.installationId, { deferJobs: true })
      const completed = await this.installations.finishUpgrade(current.installationId)
      await this.#storageUpgrade.complete(current.installationId, nextSchema).catch(error => console.error("[subapp] 清理已完成迁移快照失败", error))
      this.#resumeJobs(current.installationId)
      return completed
    } catch (error) {
      await this.#settleUpgradeFailure(current.installationId)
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

  get aiRunnerConfigured(): boolean { return this.#aiRunnerConfigured }

  /** 与安装候选使用相同快照、构建和包校验，但不签名、不发布、不创建候选。 */
  async inspectSubapp(input: { source: string; sourceBoundary?: string }): Promise<SubappPackageManifest> {
    return await this.#builder.inspect(undefined, input.source, {
      sourceBoundary: input.sourceBoundary,
      validateManifest: manifest => {
        if (manifest.minimumHostVersion !== undefined && compareSemver(this.#hostVersion, manifest.minimumHostVersion) < 0) throw new SubappPackageError(`当前 Host ${this.#hostVersion} 低于 Subapp 最低版本 ${manifest.minimumHostVersion}。`)
      },
    })
  }

  /** 启动临时构建产物，可选择使用独立空存储，不创建安装记录。 */
  async diagnoseSubapp(input: { source: string; sourceBoundary?: string; setupCases?: readonly SubappRuntimeDiagnosticCase[]; cases: readonly SubappRuntimeDiagnosticCase[]; uiSteps?: readonly SubappRuntimeDiagnosticUiStep[]; temporaryStorage?: boolean; networkFixtures?: readonly SubappRuntimeDiagnosticNetworkFixture[]; aiFixtures?: readonly SubappRuntimeDiagnosticAiFixture[]; jobInput?: Record<string, unknown>; jobBindings?: SubappRuntimeDiagnosticCase["bindings"] }): Promise<{ packageId: string; runtime: SubappRuntimeDiagnosticResult }> {
    if (this.#closing) throw new SubappPackageError("Host 正在关闭，无法运行 Subapp 诊断。")
    return await this.#builder.inspectRuntime(input.source, {
      sourceBoundary: input.sourceBoundary,
      validateManifest: manifest => {
        if (manifest.minimumHostVersion !== undefined && compareSemver(this.#hostVersion, manifest.minimumHostVersion) < 0) throw new SubappPackageError(`当前 Host ${this.#hostVersion} 低于 Subapp 最低版本 ${manifest.minimumHostVersion}。`)
      },
    }, async (manifest, directory) => {
      if (this.#closing) throw new SubappPackageError("Host 正在关闭，无法运行 Subapp 诊断。")
      const runtime = await runSubappRuntimeDiagnostic({ host: this.#host, preload: this.#preload, manifest, directory, setupCases: input.setupCases, cases: input.cases, uiSteps: input.uiSteps, temporaryStorage: input.temporaryStorage, networkFixtures: input.networkFixtures, aiFixtures: input.aiFixtures, jobInput: input.jobInput, jobBindings: input.jobBindings })
      return { packageId: manifest.packageId, runtime }
    })
  }

  canRotateLocalSigning(): boolean { return this.#rotateLocalSigning !== undefined }
  async rotateLocalSigning(): Promise<void> {
    if (this.#rotateLocalSigning === undefined) throw new SubappPackageError("当前版本未启用本机签名密钥。")
    await this.#rotateLocalSigning()
  }

  async getInstallReview(input: { candidateId: string; trustedSenderId: number }): Promise<SubappInstallReview> {
    const candidate = this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    const installations = await this.installations.list()
    this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    const targets = installations.filter(installation => installation.packageId === candidate.manifest.packageId
      && (installation.state === "ready" || installation.state === "disabled") && installation.upgrade === undefined && installation.recovery === undefined)
    const trust = await this.#loadPackageTrust()
    const upgradeTargets = (await Promise.all(targets.map(async installation => {
      try {
        const { manifest } = await resolvePackage(this.#dataRoot, installation, trust)
        const markerVersion = await this.migrations.version(installation.installationId)
        return {
          installation,
          storageSchemaVersion: Math.max(markerVersion, manifest.storageSchemaVersion ?? 0),
          storageWriteAccess: manifest.formatVersion !== 1 ? "service" as const : "ui-and-service" as const,
          reviewToken: this.#upgradeReviewToken(candidate, installation, markerVersion),
        }
      } catch (error) {
        // 不可信或丢失的旧包不能升级，也不能阻止用户安装新的实例。
        if (!(error instanceof SubappPackageError) && (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
        console.warn("[subapp] 无法验证升级目标", installation.installationId, error)
        return undefined
      }
    }))).filter(target => target !== undefined)
    this.#candidates.inspect(input.candidateId, input.trustedSenderId)
    return { candidateId: candidate.candidateId, packageHash: candidate.packageHash, trust: candidate.trust, expiresAt: candidate.expiresAt, manifest: candidate.manifest, upgradeTargets, unavailableUpgradeTargets: targets.length - upgradeTargets.length }
  }

  #upgradeReviewToken(candidate: SubappInstallCandidate, installation: StoredInstallation, markerVersion: number): string {
    return createHmac("sha256", this.#reviewSecret).update(JSON.stringify([candidate.candidateId, candidate.packageHash, candidate.trustedSenderId, installation, markerVersion])).digest("hex")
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
    // UI 恢复可能重建 Runtime，必须与停用、撤权和卸载串行，避免旧恢复重新启动已停用的应用。
    const operation = this.#uiOperation.then(async () => await this.#withInstallationOperation(installationId, async () => {
      if (generation !== this.#uiGeneration) return
      const previous = this.#visibleInstallationId
      if (previous !== undefined && previous !== installationId) {
        this.runtimes.hideUi(previous)
        this.#visibleInstallationId = undefined
      }
      await this.runtimes.showUi(installationId, subappWorkspaceBounds(this.#host, this.#sidebarCollapsed), () => !this.#crashedInstallations.has(installationId))
      if (generation !== this.#uiGeneration) {
        this.runtimes.hideUi(installationId)
        return
      }
      this.#visibleInstallationId = installationId
    }))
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
      ...(job.scheduledAt === undefined ? {} : { scheduledAt: job.scheduledAt }),
      attempt: job.attempt,
      ...(job.progress === undefined ? {} : { progress: { current: job.progress.current, ...(job.progress.total === undefined ? {} : { total: job.progress.total }) } }),
      ...(job.error === undefined ? {} : { error: { code: job.error.code } }),
    }))
  }

  async cancelJob(jobId: string): Promise<void> {
    if (await this.jobs.get(jobId) === undefined) throw new SubappPackageError("Job 不存在。")
    await this.jobs.cancel(jobId)
  }

  /** 工坊可清理旧应用无法自行删除的历史，每次最多处理 500 项。 */
  async clearCompletedJobs(installationId: string): Promise<number> {
    if (await this.installations.get(installationId) === undefined) throw new SubappPackageError("installation 不存在。")
    const jobs = await this.jobs.list({ installationId, origin: "subapp", limit: 500 })
    let deleted = 0
    for (const job of jobs) {
      if (job.state !== "succeeded" && job.state !== "failed" && job.state !== "cancelled") continue
      try { await this.jobs.deleteCompleted({ jobId: job.jobId, installationId }); deleted += 1 }
      catch (error) { if (await this.jobs.get(job.jobId) !== undefined) throw error }
    }
    return deleted
  }

  async listDiagnostics(input: { kind: SubappDiagnosticKind; installationId?: string; limit?: number }): Promise<readonly SubappDiagnosticEvent[]> {
    const events = (await this.diagnostics.list(input)).map(event => ({
      at: event.at,
      installationId: event.installationId,
      ...(typeof event.state === "string" ? { state: event.state } : {}),
      ...(typeof event.operation === "string" ? { operation: event.operation } : {}),
      ...(typeof event.outcome === "string" ? { outcome: event.outcome } : {}),
      ...(typeof event.code === "string" ? { code: event.code } : {}),
    }))
    if (input.kind !== "sdk") return events
    const installations = await this.installations.list()
    const usage = installations.filter(installation => input.installationId === undefined || installation.installationId === input.installationId).map(installation => ({ at: Date.now(), installationId: installation.installationId, operation: "resource.usage", usage: this.jobResources.installationUsage(installation.installationId) }))
    return [...usage, ...events].slice(0, Math.min(Math.max(input.limit ?? 100, 1), 500))
  }

  async enableInstallation(installationId: string, confirmedUpgrade?: StoredInstallation): Promise<void> {
    await this.#withInstallationOperation(installationId, async () => {
      const installation = await this.installations.get(installationId)
      if (installation === undefined) throw new SubappPackageError("installation 不存在。")
      if (installation.state !== "disabled" && installation.state !== "failed") throw new SubappPackageError("仅已停用或启动失败的应用可以重新启用。")
      if (installation.recovery !== undefined && installation.upgrade === undefined) throw new SubappPackageError(installation.recovery.message)
      if (installation.upgrade !== undefined) {
        if (installation.upgrade.phase !== "recovery" || installation.recovery?.retryAllowed !== true) throw new SubappPackageError(installation.recovery?.message ?? "升级尚未完成，无法启动应用。")
        // A millisecond timestamp can be reused by two writes; bind confirmation to the entire reviewed state.
        if (confirmedUpgrade === undefined || JSON.stringify(confirmedUpgrade) !== JSON.stringify(installation))
          throw new SubappPackageError("重试升级前需要用户确认当前版本。")
        const manifest = (await this.#resolvePackage(installation)).manifest
        this.#assertGrant(installation, manifest)
        const targetSchema = installation.upgrade.targetSchemaVersion ?? installation.upgrade.schemaVersion
        const expectedMarker = installation.upgrade.targetSchemaVersion ?? installation.upgrade.storageMarkerVersion
        if (await this.migrations.version(installationId) !== expectedMarker
          || (manifest.storageSchemaVersion ?? targetSchema) !== targetSchema)
          throw new SubappPackageError("应用数据 schema 已改变，无法安全继续升级。")
        await this.installations.startUpgrade(installationId)
        try {
          await this.#startInstallation(installationId, { deferJobs: true })
          await this.installations.finishUpgrade(installationId)
          await this.#storageUpgrade.complete(installationId, targetSchema).catch(error => console.error("[subapp] 清理已完成迁移快照失败", error))
          this.#resumeJobs(installationId)
        } catch (error) {
          await this.#settleUpgradeFailure(installationId)
          throw error
        }
        return
      }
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

  /** 先收敛未完成的升级，再启动应用和恢复后台任务。 */
  async restore(): Promise<void> {
    // 不允许新任务在 recover 扫描旧 running 状态时启动。
    this.#restoring = true
    const installations = await this.installations.list()
    for (const installation of installations) {
      try {
        if (installation.upgrade?.phase === "stopping" || installation.upgrade?.phase === "prepared") {
          await this.#restorePreparedUpgrade(installation, { resumeJobs: false })
          continue
        }
        if (installation.upgrade?.phase === "starting") {
          await this.#requireUpgradeRecovery(installation.installationId, true)
          continue
        }
        if (installation.upgrade?.phase === "recovery") {
          this.jobs.pauseInstallation(installation.installationId)
          continue
        }
        if (installation.state === "upgrading") {
          this.jobs.pauseInstallation(installation.installationId)
          await this.installations.requireLegacyUpgradeRecovery(installation.installationId)
          continue
        }
        if (installation.state === "starting") {
          await this.runtimes.fail(installation.installationId, "Host 在应用启动期间退出，请重新启用应用。")
          continue
        }
        if (installation.state !== "ready") continue
        await this.installations.transition(installation.installationId, "disabled")
        await this.#startInstallation(installation.installationId, { resumeJobs: false })
      } catch (error) {
        const latest = await this.installations.get(installation.installationId)
        if (latest?.upgrade !== undefined) await this.#requireUpgradeRecovery(installation.installationId, false).catch(recoveryError => console.error("[subapp] 记录升级恢复状态失败", recoveryError))
        console.error(`[subapp] 恢复 ${installation.packageId} 失败`, error)
      }
    }
    try {
      await this.jobs.recover()
      await this.jobResources.reconcileJobs(async jobId => await this.jobs.get(jobId))
    }
    catch (error) { console.error("[subapp] Job 恢复失败", error); return }
    this.#restoring = false
    for (const installation of installations) this.#sdk.kickOutbox(installation.installationId)
    void this.jobs.drain().catch(error => console.error("[subapp] Job 调度失败", error))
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
    this.jobResources.close()
  }

  async #startInstallation(installationId: string, options: { resumeJobs?: boolean; deferJobs?: boolean } = {}): Promise<void> {
    const installation = await this.installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    try {
      const manifest = (await this.#resolvePackage(installation)).manifest
      this.#assertGrant(installation, manifest)
      if (installation.upgrade === undefined) await this.#storageUpgrade.complete(installationId, manifest.storageSchemaVersion ?? 0)
      await this.#sdk.configureRecordModels(installationId, manifest.recordModels ?? [])
      this.#sdk.configureJobEvents(installationId, manifest.jobEvents ?? [])
      this.#crashedInstallations.delete(installationId)
      await this.runtimes.start(installationId)
      this.#extensions.install({ packageId: installation.packageId, installationId, extension: manifest.extension, grant: installation.grant })
      if (this.#crashedInstallations.has(installationId)) throw new SubappPackageError("Subapp Service 在启动期间崩溃。")
      if (options.deferJobs !== true) {
        this.jobs.resumeInstallation(installationId)
        this.#sdk.kickOutbox(installationId)
        if (options.resumeJobs !== false) void this.jobs.drain().catch(error => console.error("[subapp] Job 调度失败", error))
      }
    } catch (error) {
      await this.runtimes.fail(installationId, error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  #assertGrant(installation: SubappInstallation, manifest: SubappPackageManifest): void {
    const requested = new Map(manifest.capabilities.map(capability => [capability.name, capability]))
    if (installation.grant.installationId !== installation.installationId || installation.grant.packageId !== installation.packageId || installation.grant.packageVersion !== installation.packageVersion
      || installation.grant.capabilities.some(capability => !requested.has(capability))
      || installation.grant.scopedCapabilities.some(capability => !installation.grant.capabilities.includes(capability.name) || capability.scopes.some(scope => !(requested.get(capability.name)?.scopes ?? []).includes(scope))))
      throw new SubappPackageError("应用授权与当前 package 声明不一致，拒绝启动。")
  }

  #resumeJobs(installationId: string): void {
    this.jobs.resumeInstallation(installationId)
    this.#sdk.kickOutbox(installationId)
    void this.jobs.drain().catch(error => console.error("[subapp] Job 调度失败", error))
  }

  async #restorePreparedUpgrade(installation: StoredInstallation, options: { resumeJobs?: boolean } = {}): Promise<void> {
    const upgrade = installation.upgrade
    if (upgrade === undefined || (upgrade.phase !== "stopping" && upgrade.phase !== "prepared")) throw new SubappPackageError("升级状态无法安全回退。")
    const previous = upgrade.phase === "prepared" ? installation.rollback : installation
    if (previous === undefined || (upgrade.phase === "prepared" && installation.rollback?.grant === undefined)) throw new SubappPackageError("升级缺少旧版本授权，无法安全回退。")
    const reference = { packageId: installation.packageId, packageVersion: previous.packageVersion, packageHash: previous.packageHash }
    const manifest = (await this.#resolvePackage(reference)).manifest
    await this.runtimes.disable(installation.installationId)
    await this.#sdk.closeInstallation(installation.installationId)
    if (upgrade.targetSchemaVersion !== undefined) await this.#storageUpgrade.rollback(installation.installationId, { from: upgrade.schemaVersion, to: upgrade.targetSchemaVersion, markerVersion: upgrade.storageMarkerVersion })
    const markerVersion = await this.migrations.version(installation.installationId)
    if (markerVersion !== upgrade.storageMarkerVersion || Math.max(markerVersion, manifest.storageSchemaVersion ?? 0) !== upgrade.schemaVersion)
      throw new SubappPackageError("应用数据 schema 已改变，无法安全回退。")
    if (upgrade.phase === "stopping") await this.installations.cancelPreparedUpgrade(installation.installationId)
    else await this.installations.rollback(installation.installationId, Date.now(), "disabled")
    if (upgrade.wasReady) await this.#startInstallation(installation.installationId, { resumeJobs: options.resumeJobs })
  }

  async #requireUpgradeRecovery(installationId: string, retryAllowed: boolean): Promise<void> {
    this.jobs.pauseInstallation(installationId)
    await this.runtimes.fail(installationId, "升级中断，需要恢复。")
    await this.installations.requireUpgradeRecovery(installationId, retryAllowed)
  }

  async #settleUpgradeFailure(installationId: string): Promise<void> {
    const installation = await this.installations.get(installationId)
    if (installation?.upgrade === undefined) return
    if (installation.upgrade.phase === "stopping" || installation.upgrade.phase === "prepared") {
      try { await this.#restorePreparedUpgrade(installation); return }
      catch (error) {
        const latest = await this.installations.get(installationId)
        if (latest?.upgrade !== undefined) await this.#requireUpgradeRecovery(installationId, false)
        console.error("[subapp] 恢复升级前版本失败", error)
        return
      }
    }
    await this.#requireUpgradeRecovery(installationId, installation.upgrade.phase === "starting")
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
