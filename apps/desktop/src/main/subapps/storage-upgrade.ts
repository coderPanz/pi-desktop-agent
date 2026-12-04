import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { appendFile, cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import type { SubappRecordModel, SubappStorageMigration } from "@pi/shared-types"

import { isServiceJson } from "./service-schema.ts"
import { StorageBroker } from "./storage-broker.ts"
import type { SubappStorageMigrations } from "./storage-migrations.ts"

type Journal = { version: 1; phase: "snapshotting" | "ready"; markerVersion: number; markerPresent: boolean; dataPresent: boolean; from: number; to: number; snapshotHash?: string }
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT"

/** 仅在 Runtime、Job 和 Broker 完全停止后使用；应用执行前保留可重复恢复的快照。 */
export class SubappStorageUpgrade {
  readonly #dataRoot: string
  readonly #migrations: SubappStorageMigrations
  constructor(dataRoot: string, migrations: SubappStorageMigrations) { this.#dataRoot = path.resolve(dataRoot); this.#migrations = migrations }

  async apply(input: { installationId: string; from: number; to: number; markerVersion: number; steps: readonly SubappStorageMigration[]; models: readonly SubappRecordModel[] }): Promise<void> {
    const root = this.#root(input.installationId)
    const data = path.join(root, "data")
    const snapshot = path.join(root, ".storage-migration-snapshot")
    if (await this.#journal(input.installationId) !== undefined) throw new Error("已有未处理的数据迁移记录。")
    if (await this.#migrations.version(input.installationId) !== input.markerVersion) throw new Error("迁移前 storage schema marker 已改变。")
    const dataPresent = await exists(data)
    const markerPresent = await exists(path.join(root, "storage-schema.json"))
    const journal: Journal = { version: 1, phase: "snapshotting", markerVersion: input.markerVersion, markerPresent, dataPresent, from: input.from, to: input.to }
    await atomicWrite(path.join(root, "storage-migration.json"), journal)
    await rm(snapshot, { recursive: true, force: true })
    await mkdir(snapshot, { recursive: true })
    let snapshotHash: string | undefined
    if (dataPresent) {
      const before = await hashDirectory(data)
      await cp(data, path.join(snapshot, "data"), { recursive: true, dereference: false, errorOnExist: true })
      snapshotHash = await hashDirectory(path.join(snapshot, "data"))
      if (snapshotHash !== before || await hashDirectory(data) !== before) throw new Error("数据快照期间源文件发生变化。")
    }
    await atomicWrite(path.join(root, "storage-migration.json"), { ...journal, phase: "ready", ...(snapshotHash === undefined ? {} : { snapshotHash }) })
    await this.#migrations.migrate({ installationId: input.installationId, targetVersion: input.to, run: async () => {
      const broker = await StorageBroker.open({ dataRoot: path.join(this.#dataRoot, "subapps"), installationId: input.installationId })
      await broker.close()
      const db = new DatabaseSync(path.join(data, "storage.sqlite"))
      try { applySteps(db, input.steps) } finally { db.close() }
      const validation = await StorageBroker.open({ dataRoot: path.join(this.#dataRoot, "subapps"), installationId: input.installationId })
      try { validation.configureModels(input.models) } finally { await validation.close() }
    } })
  }

  /** 恢复过程可在任何中断点重试；仅允许在新代码启动之前调用。 */
  async rollback(installationId: string, expected: { from: number; to: number; markerVersion: number }): Promise<void> {
    const root = this.#root(installationId)
    const journal = await this.#journal(installationId)
    if (journal === undefined) return
    if (journal.from !== expected.from || journal.to !== expected.to || journal.markerVersion !== expected.markerVersion) throw new Error("数据迁移日志与升级状态不一致，拒绝自动恢复。")
    if (journal.phase === "ready") {
      const snapshotData = path.join(root, ".storage-migration-snapshot", "data")
      const restore = path.join(root, ".storage-migration-restore")
      if (journal.dataPresent && (!await exists(snapshotData) || await hashDirectory(snapshotData) !== journal.snapshotHash)) throw new Error("数据迁移快照缺失或损坏，无法安全恢复。")
      await rm(restore, { recursive: true, force: true })
      if (journal.dataPresent) {
        await cp(snapshotData, restore, { recursive: true, dereference: false, errorOnExist: true })
        if (await hashDirectory(restore) !== journal.snapshotHash) throw new Error("数据迁移恢复副本校验失败。")
      }
      await rm(path.join(root, "data"), { recursive: true, force: true })
      if (journal.dataPresent) await rename(restore, path.join(root, "data"))
      const marker = path.join(root, "storage-schema.json")
      if (journal.markerPresent) await atomicWrite(marker, { version: journal.markerVersion })
      else await rm(marker, { force: true })
    }
    await this.#record(root, journal, "rolled_back")
    await rm(path.join(root, "storage-migration.json"), { force: true })
    await rm(path.join(root, ".storage-migration-snapshot"), { recursive: true, force: true })
    await rm(path.join(root, ".storage-migration-restore"), { recursive: true, force: true })
  }

  /** 只在升级完成且 metadata 已清除 upgrade 后调用，绝不恢复快照。 */
  async complete(installationId: string, targetVersion: number): Promise<void> {
    const root = this.#root(installationId)
    const journal = await this.#journal(installationId)
    if (journal === undefined) {
      await rm(path.join(root, ".storage-migration-snapshot"), { recursive: true, force: true })
      await rm(path.join(root, ".storage-migration-restore"), { recursive: true, force: true })
      return
    }
    if (journal.phase !== "ready" || journal.to !== targetVersion || await this.#migrations.version(installationId) !== targetVersion) throw new Error("数据迁移日志与当前版本不一致，拒绝清理快照。")
    await this.#record(root, journal, "completed")
    await rm(path.join(root, "storage-migration.json"), { force: true })
    await rm(path.join(root, ".storage-migration-snapshot"), { recursive: true, force: true })
    await rm(path.join(root, ".storage-migration-restore"), { recursive: true, force: true })
  }

  async #record(root: string, journal: Journal, outcome: string): Promise<void> {
    await appendFile(path.join(root, "storage-migration-history.jsonl"), `${JSON.stringify({ at: Date.now(), from: journal.from, to: journal.to, outcome })}\n`, "utf8")
  }

  async #journal(installationId: string): Promise<Journal | undefined> {
    const content = await readFile(path.join(this.#root(installationId), "storage-migration.json"), "utf8").catch(error => missing(error) ? undefined : Promise.reject(error))
    if (content === undefined) return undefined
    let value: unknown
    try { value = JSON.parse(content) as unknown } catch { throw new Error("数据迁移日志无效，拒绝自动恢复。") }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("数据迁移日志无效，拒绝自动恢复。")
    const entry = value as Partial<Journal>
    if (entry.version !== 1 || (entry.phase !== "snapshotting" && entry.phase !== "ready") || !Number.isSafeInteger(entry.markerVersion) || entry.markerVersion! < 0 || typeof entry.markerPresent !== "boolean" || typeof entry.dataPresent !== "boolean" || !Number.isSafeInteger(entry.from) || !Number.isSafeInteger(entry.to) || entry.from! < 0 || entry.to! <= entry.from! || (entry.phase === "ready" && entry.dataPresent && (typeof entry.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(entry.snapshotHash)))) throw new Error("数据迁移日志无效，拒绝自动恢复。")
    return entry as Journal
  }

  #root(installationId: string): string {
    if (!idPattern.test(installationId)) throw new Error("Subapp installationId 无效。")
    return path.join(this.#dataRoot, "subapps", "installations", installationId)
  }
}

const exists = async (file: string): Promise<boolean> => await lstat(file).then(() => true).catch(error => missing(error) ? false : Promise.reject(error))
const hashDirectory = async (root: string): Promise<string> => {
  const digest = createHash("sha256")
  const walk = async (directory: string, relative: string): Promise<void> => {
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("数据快照包含非目录或符号链接。")
    digest.update(JSON.stringify([relative, "directory"]))
    const entries = (await readdir(directory)).sort()
    for (const name of entries) {
      const child = path.join(directory, name)
      const childRelative = path.join(relative, name)
      const info = await lstat(child)
      if (info.isSymbolicLink()) throw new Error("数据快照不允许符号链接。")
      if (info.isDirectory()) await walk(child, childRelative)
      else if (info.isFile()) {
        const fileHash = createHash("sha256")
        for await (const chunk of createReadStream(child)) fileHash.update(chunk as Buffer)
        digest.update(JSON.stringify([childRelative, "file", info.size, fileHash.digest("hex")]))
      } else throw new Error("数据快照包含不支持的文件类型。")
    }
  }
  await walk(root, "")
  return digest.digest("hex")
}
const atomicWrite = async (target: string, value: unknown): Promise<void> => {
  const temporary = `${target}.${randomUUID()}.tmp`
  try { await writeFile(temporary, JSON.stringify(value)); await rename(temporary, target) }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error }
}

const applySteps = (db: DatabaseSync, steps: readonly SubappStorageMigration[]): void => {
  db.exec("BEGIN IMMEDIATE")
  try {
    const select = db.prepare("SELECT scope, key, value FROM records WHERE collection = ?")
    const update = db.prepare("UPDATE records SET value = ? WHERE scope = ? AND collection = ? AND key = ?")
    let processed = 0
    for (const step of steps) for (const operation of step.operations) {
      const rows = select.all(operation.collection) as unknown as { scope: string; key: string; value: string }[]
      processed += rows.length
      if (processed > 100_000) throw new Error("数据迁移超过记录处理上限。")
      for (const row of rows) {
        const value: unknown = JSON.parse(row.value)
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("数据迁移只支持 object 记录。")
        const record = value as Record<string, unknown>
        if (operation.type === "renameField") {
          if (!Object.hasOwn(record, operation.from)) continue
          if (Object.hasOwn(record, operation.to)) throw new Error("数据迁移目标字段已存在。")
          record[operation.to] = record[operation.from]
          delete record[operation.from]
        } else if (operation.type === "removeField") delete record[operation.field]
        else if (!Object.hasOwn(record, operation.field)) record[operation.field] = operation.value
        if (!isServiceJson(record)) throw new Error("迁移后的记录超出 JSON 大小或深度限制。")
        update.run(JSON.stringify(record), row.scope, operation.collection, row.key)
      }
    }
    const oversized = db.prepare("SELECT 1 FROM records GROUP BY scope HAVING SUM(length(CAST(value AS BLOB))) > ? LIMIT 1").get(10 * 1024 * 1024)
    if (oversized !== undefined) throw new Error("迁移后的记录超出 scope 配额。")
    db.exec("COMMIT")
  } catch (error) { db.exec("ROLLBACK"); throw error }
}
