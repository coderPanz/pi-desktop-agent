import { randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappGrant, SubappInstallation, SubappInstallationState } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"

const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

export interface StoredInstallation extends SubappInstallation {
  rollback?: { packageVersion: string; packageHash: string; grant?: SubappGrant }
}

const transitions: Readonly<Record<SubappInstallationState, readonly SubappInstallationState[]>> = {
  candidate: ["confirmed"],
  confirmed: ["installed"],
  installed: ["starting", "disabled", "removing"],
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

  /** grant 只能由 Host 更新；运行时请求携带的 capability / scope 永不可信。 */
  async updateGrant(installationId: string, grant: SubappGrant, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (grant.installationId !== installationId || grant.packageId !== current.packageId || grant.packageVersion !== current.packageVersion)
      throw new SubappPackageError("更新 grant 与 installation package 引用不一致。")
    const next = { ...current, grant, updatedAt: now }
    await writeAtomic(this.#metadataFile(installationId), next)
    return next
  }

  async beginUpgrade(installationId: string, next: { packageVersion: string; packageHash: string }, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (!transitions[current.state].includes("upgrading")) throw new SubappPackageError("当前 installation 不允许升级。")
    const upgraded: StoredInstallation = {
      ...current,
      packageVersion: next.packageVersion,
      packageHash: next.packageHash,
      rollback: { packageVersion: current.packageVersion, packageHash: current.packageHash, grant: current.grant },
      grant: { ...current.grant, packageVersion: next.packageVersion },
      state: "upgrading",
      updatedAt: now,
    }
    await writeAtomic(this.#metadataFile(installationId), upgraded)
    return upgraded
  }

  async rollback(installationId: string, now: number = Date.now()): Promise<StoredInstallation> {
    const current = await this.#required(installationId)
    if (current.rollback === undefined || (current.state !== "upgrading" && current.state !== "failed" && current.state !== "disabled"))
      throw new SubappPackageError("当前 installation 没有可用的回滚版本。")
    const restored: StoredInstallation = {
      ...current,
      packageVersion: current.rollback.packageVersion,
      packageHash: current.rollback.packageHash,
      rollback: undefined,
      grant: current.rollback.grant ?? { ...current.grant, packageVersion: current.rollback.packageVersion },
      state: "ready",
      updatedAt: now,
    }
    await writeAtomic(this.#metadataFile(installationId), restored)
    return restored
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
