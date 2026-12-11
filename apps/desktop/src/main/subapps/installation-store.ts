import { randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappGrant, SubappInstallation, SubappInstallationState } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"

const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

export interface StoredInstallation extends SubappInstallation {
  rollback?: { packageVersion: string; packageHash: string; grant?: SubappGrant }
  upgrade?: { phase: "stopping" | "prepared" | "starting" | "recovery"; wasReady: boolean; schemaVersion: number; storageMarkerVersion: number; targetSchemaVersion?: number }
}

const transitions: Readonly<Record<SubappInstallationState, readonly SubappInstallationState[]>> = {
  candidate: ["confirmed"],
  confirmed: ["installed"],
  installed: ["starting", "failed", "disabled", "removing"],
  starting: ["ready", "failed", "disabled"],
  ready: ["disabled", "failed", "upgrading", "removing"],
  disabled: ["starting", "failed", "upgrading", "removing"],
  failed: ["starting", "disabled", "removing"],
  upgrading: ["ready", "failed", "disabled"],
  removing: [],
}

/**
 * 安装实例状态与 package 版本引用分开存放。删除 / 升级 installation metadata 不会修改
 * `subapps/packages/` 下的不可变 package；删除数据由 Storage Broker 生命周期单独处理。
 */
export class SubappInstallationStore {
  readonly #root: string

  constructor(dataRoot: string) {
    this.#root = path.join(path.resolve(dataRoot), "subapps", "installations")
  }

  async create(input: {
    installationId?: string
    packageId: string
    packageVersion: string
    packageHash: string
    grant: SubappGrant
    now?: number
  }): Promise<StoredInstallation> {
    const installationId = input.installationId ?? randomUUID()
    assertInstallationId(installationId)
    if (input.grant.installationId !== installationId) throw new SubappPackageError("grant 必须绑定安装实例。")
    const now = input.now ?? Date.now()
    const installation: StoredInstallation = {
      installationId,
      packageId: input.packageId,
      packageVersion: input.packageVersion,
      packageHash: input.packageHash,
      state: "installed",
      createdAt: now,
      updatedAt: now,
      grant: input.grant,
    }
    const target = this.#metadataFile(installationId)
    await mkdir(path.dirname(target), { recursive: true })
    const existing = await this.get(installationId)
    if (existing !== undefined) throw new SubappPackageError("installationId 已存在。")
    await writeAtomic(target, installation)
    return installation
  }

  async get(installationId: string): Promise<StoredInstallation | undefined> {
    assertInstallationId(installationId)
    return await readFile(this.#metadataFile(installationId), "utf8")
      .then(value => JSON.parse(value) as StoredInstallation)
      .catch(error => (isMissing(error) ? undefined : Promise.reject(error)))
  }

  async list(): Promise<readonly StoredInstallation[]> {
    const directories = await readdir(this.#root, { withFileTypes: true }).catch(error => (isMissing(error) ? [] : Promise.reject(error)))
    const values = await Promise.all(directories.filter(entry => entry.isDirectory()).map(async entry => await this.get(entry.name)))
    return values.filter((value): value is StoredInstallation => value !== undefined).sort((left, right) => left.createdAt - right.createdAt)
  }

  async transition(installationId: string, state: SubappInstallationState, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (!transitions[current.state].includes(state))
      throw new SubappPackageError(`不允许 installation 从 ${current.state} 转为 ${state}。`)
    const next = { ...current, state, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), next)
    return next
  }

  /** 显示名称属于安装实例元数据，不修改已签名的应用包。 */
  async rename(installationId: string, name: string, now: number = Date.now()): Promise<StoredInstallation> {
    const displayName = name.trim()
    if (displayName.length === 0 || displayName.length > 80 || Array.from(displayName).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) throw new SubappPackageError("应用名称须为 1 到 80 个字符，且不能包含控制字符。")
    const current = await this.#required(installationId)
    const next = { ...current, displayName, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), next)
    return next
  }

  async setAiModel(installationId: string, modelId: string | undefined, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    const next = { ...current, aiModelId: modelId, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), next)
    return next
  }

  /** grant 只能由 Host 更新；运行时请求携带的 capability / scope 永不可信。 */
  async updateGrant(installationId: string, grant: SubappGrant, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (grant.installationId !== installationId || grant.packageId !== current.packageId || grant.packageVersion !== current.packageVersion)
      throw new SubappPackageError("更新 grant 与 installation package 引用不一致。")
    const next = { ...current, grant, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), next)
    return next
  }

  /** 在停止旧 Runtime 之前记录意图，重启后可以恢复原来的运行状态。 */
  async prepareUpgrade(installationId: string, schemaVersion: number, storageMarkerVersion: number, now: number = Date.now(), targetSchemaVersion?: number): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if ((current.state !== "ready" && current.state !== "disabled") || current.upgrade !== undefined || !Number.isInteger(schemaVersion) || schemaVersion < 0
      || !Number.isInteger(storageMarkerVersion) || storageMarkerVersion < 0 || storageMarkerVersion > schemaVersion || (targetSchemaVersion !== undefined && (!Number.isSafeInteger(targetSchemaVersion) || targetSchemaVersion <= schemaVersion)))
      throw new SubappPackageError("当前 installation 不允许开始升级。")
    const prepared: StoredInstallation = { ...current, upgrade: { phase: "stopping", wasReady: current.state === "ready", schemaVersion, storageMarkerVersion, ...(targetSchemaVersion === undefined ? {} : { targetSchemaVersion }) }, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), prepared)
    return prepared
  }

  async beginUpgrade(installationId: string, next: { packageVersion: string; packageHash: string; grant?: SubappGrant }, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (!transitions[current.state].includes("upgrading")) throw new SubappPackageError("当前 installation 不允许升级。")
    if (current.upgrade !== undefined && current.upgrade.phase !== "stopping") throw new SubappPackageError("Subapp 升级状态无效。")
    const grant = next.grant ?? { ...current.grant, packageVersion: next.packageVersion }
    if (grant.installationId !== installationId || grant.packageId !== current.packageId || grant.packageVersion !== next.packageVersion)
      throw new SubappPackageError("升级 grant 与目标 package 不一致。")
    const upgraded: StoredInstallation = {
      ...current,
      packageVersion: next.packageVersion,
      packageHash: next.packageHash,
      rollback: { packageVersion: current.packageVersion, packageHash: current.packageHash, grant: current.grant },
      grant,
      ...(current.upgrade === undefined ? {} : { upgrade: { ...current.upgrade, phase: "prepared" } }),
      state: "upgrading",
      updatedAt: now,
    }
    await writeAtomic(this.#metadataFile(installationId), upgraded)
    return upgraded
  }

  async rollback(installationId: string, now: number = Date.now(), state: "ready" | "disabled" = "ready"): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.rollback === undefined || (current.state !== "upgrading" && current.state !== "failed" && current.state !== "disabled"))
      throw new SubappPackageError("当前 installation 没有可用的回滚版本。")
    const restored: StoredInstallation = {
      ...current,
      packageVersion: current.rollback.packageVersion,
      packageHash: current.rollback.packageHash,
      rollback: undefined,
      upgrade: undefined,
      recovery: undefined,
      grant: current.rollback.grant ?? { ...current.grant, packageVersion: current.rollback.packageVersion },
      state,
      updatedAt: now,
    }
    await writeAtomic(this.#metadataFile(installationId), restored)
    return restored
  }

  /** 仅适用于新 package 尚未切换的 stopping 阶段。 */
  async cancelPreparedUpgrade(installationId: string, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.upgrade?.phase !== "stopping") throw new SubappPackageError("当前升级不能直接取消。")
    const restored: StoredInstallation = { ...current, state: "disabled", upgrade: undefined, recovery: undefined, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), restored)
    return restored
  }

  /** 必须在启动新代码之前持久化；此后不能假定旧代码可读取当前数据。 */
  async startUpgrade(installationId: string, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.upgrade === undefined || !["prepared", "recovery"].includes(current.upgrade.phase) || (current.state !== "disabled" && current.state !== "failed"))
      throw new SubappPackageError("当前升级不能启动。")
    if (current.upgrade.phase === "recovery" && current.recovery?.retryAllowed !== true) throw new SubappPackageError("当前升级需要先修复数据或安装包。")
    const starting: StoredInstallation = { ...current, upgrade: { ...current.upgrade, phase: "starting" }, recovery: undefined, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), starting)
    return starting
  }

  async finishUpgrade(installationId: string, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.upgrade?.phase !== "starting" || current.state !== "ready") throw new SubappPackageError("当前升级尚未成功启动。")
    const completed: StoredInstallation = { ...current, upgrade: undefined, rollback: undefined, recovery: undefined, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), completed)
    return completed
  }

  async requireUpgradeRecovery(installationId: string, retryAllowed: boolean, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.upgrade === undefined || current.state !== "failed") throw new SubappPackageError("当前 installation 不能进入升级恢复状态。")
    const message = retryAllowed
      ? "升级中断，新版本可能已修改数据。数据没有回滚；可检查数据后重试当前版本。"
      : "升级中断，无法确认安装包或数据兼容性。请先恢复或修复应用数据。"
    const failed: StoredInstallation = { ...current, upgrade: { ...current.upgrade, phase: "recovery" }, recovery: { kind: "upgrade", message, retryAllowed }, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), failed)
    return failed
  }

  /** 旧版本没有记录执行阶段，不能判断新代码是否已经修改数据。 */
  async requireLegacyUpgradeRecovery(installationId: string, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.state !== "upgrading" || current.upgrade !== undefined) throw new SubappPackageError("当前 installation 不是旧版升级状态。")
    const failed: StoredInstallation = {
      ...current,
      state: "failed",
      recovery: { kind: "upgrade", retryAllowed: false, message: "旧版升级中断，无法确定新版本是否已修改数据。请先备份并检查应用数据与安装包。" },
      updatedAt: now,
    }
    await writeAtomic(this.#metadataFile(installationId), failed)
    return failed
  }

  async removeMetadata(installationId: string): Promise<void> {
    assertInstallationId(installationId)
    await rm(path.dirname(this.#metadataFile(installationId)), { recursive: true, force: true })
  }

  async #required(installationId: string): Promise<StoredInstallation> {
    const installation = await this.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    return installation
  }

  #metadataFile(installationId: string): string {
    return path.join(this.#root, installationId, "installation.json")
  }
}

const assertInstallationId = (installationId: string): void => {
  if (!installationIdPattern.test(installationId)) throw new SubappPackageError("installationId 格式无效。")
}

const writeAtomic = async (target: string, value: unknown): Promise<void> => {
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  await rename(temporary, target)
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
