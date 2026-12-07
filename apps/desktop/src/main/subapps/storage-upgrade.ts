import { createHash, randomUUID } from "node:crypto"
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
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
      try { applySteps(db, input.steps, path.join(data, "blobs")) } finally { db.close() }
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

const applySteps = (db: DatabaseSync, steps: readonly SubappStorageMigration[], blobDirectory: string): void => {
  db.exec("BEGIN IMMEDIATE")
  try {
    const select = db.prepare("SELECT scope, key, value FROM records WHERE collection = ?")
    const update = db.prepare("UPDATE records SET value = ? WHERE scope = ? AND collection = ? AND key = ?")
    const selectKv = db.prepare("SELECT value FROM kv WHERE scope = ? AND key = ?")
    const renameKv = db.prepare("UPDATE kv SET key = ? WHERE scope = ? AND key = ?")
    const removeKv = db.prepare("DELETE FROM kv WHERE scope = ? AND key = ?")
    const insertKv = db.prepare("INSERT OR IGNORE INTO kv (scope, key, value) VALUES (?, ?, ?)")
    const kvBytes = db.prepare("SELECT COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS used FROM kv WHERE scope = ?")
    const blobBytes = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS used FROM blobs WHERE scope = ?")
    const selectBlob = db.prepare("SELECT bytes FROM blobs WHERE scope = ? AND id = ?")
    const updateBlob = db.prepare("UPDATE blobs SET bytes = ? WHERE scope = ? AND id = ?")
    const selectedScopes = new Set(steps.flatMap(step => step.operations.flatMap(operation => operation.type === "renameKvKey" || operation.type === "removeKvKey" || operation.type === "setKvDefault" ? [operation.scope ?? "installation"] : [])))
    const namespaces: Record<"installation" | "workspace" | "conversation", string[]> = { installation: ["installation"], workspace: [], conversation: [] }
    const scopeConditions: string[] = []
    if (selectedScopes.has("workspace")) scopeConditions.push("substr(scope, 1, 10) = 'workspace:'")
    if (selectedScopes.has("conversation")) scopeConditions.push("substr(scope, 1, 13) = 'conversation:'", "substr(scope, 1, 16) = 'conversation-v2:'")
    if (scopeConditions.length > 0) {
      // 记录、Blob 所在的 scope 也需要默认值；先冻结列表，避免前序删除改变目标集合。
      const rows = db.prepare(`SELECT DISTINCT scope FROM (SELECT scope FROM kv UNION ALL SELECT scope FROM records UNION ALL SELECT scope FROM blobs) WHERE ${scopeConditions.join(" OR ")} LIMIT 10001`).all() as unknown as { scope: string }[]
      if (rows.length > 10_000) throw new Error("KV 迁移 scope 数量超过上限。")
      for (const { scope } of rows) {
        if (scope.startsWith("workspace:")) {
          if (!validScopeId(scope.slice("workspace:".length))) throw new Error("KV 迁移遇到无效 workspace scope。")
          namespaces.workspace.push(scope)
        } else {
          assertConversationNamespace(scope)
          namespaces.conversation.push(scope)
        }
      }
    }
    const previousKvBytes = new Map([...selectedScopes].flatMap(scope => namespaces[scope].map(namespace => [namespace, Number((kvBytes.get(namespace) as { used: number | bigint }).used)] as const)))
    const previousBlobBytes = new Map<string, number>()
    let processed = 0
    let insertedKvBytes = 0
    let processedBlobBytes = 0
    for (const step of steps) for (const operation of step.operations) {
      if (operation.type === "renameKvKey" || operation.type === "removeKvKey" || operation.type === "setKvDefault") {
        const targets = namespaces[operation.scope ?? "installation"]
        processed += targets.length
        if (processed > 100_000) throw new Error("数据迁移超过处理上限。")
        for (const namespace of targets) {
          if (operation.type === "renameKvKey") {
            if (selectKv.get(namespace, operation.from) === undefined) continue
            if (selectKv.get(namespace, operation.to) !== undefined) throw new Error("KV 迁移目标键已存在。")
            renameKv.run(operation.to, namespace, operation.from)
          } else if (operation.type === "removeKvKey") removeKv.run(namespace, operation.key)
          else {
            const encoded = JSON.stringify(operation.value)
            if (Number(insertKv.run(namespace, operation.key, encoded).changes) > 0) insertedKvBytes += Buffer.byteLength(encoded, "utf8")
            if (insertedKvBytes > 16 * 1024 * 1024) throw new Error("KV 迁移新增内容超过 16 MiB 上限。")
          }
        }
        continue
      }
      if (operation.type === "renameBlobJsonField" || operation.type === "removeBlobJsonField" || operation.type === "setBlobJsonDefault" || operation.type === "spliceBlobBytes") {
        const rows = select.all(operation.collection) as unknown as { scope: string; key: string; value: string }[]
        processed += rows.length
        if (processed > 100_000) throw new Error("数据迁移超过处理上限。")
        const seen = new Set<string>()
        for (const row of rows) {
          const record: unknown = JSON.parse(row.value)
          if (typeof record !== "object" || record === null || Array.isArray(record)) throw new Error("Blob 迁移引用必须来自 object 记录。")
          if (!Object.hasOwn(record, operation.blobField)) continue
          const id = (record as Record<string, unknown>)[operation.blobField]
          if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("Blob 迁移引用无效。")
          if (row.scope.startsWith("conversation:") || row.scope.startsWith("conversation-v2:")) assertConversationNamespace(row.scope)
          else if (row.scope !== "installation" && !(row.scope.startsWith("workspace:") && validScopeId(row.scope.slice("workspace:".length)))) throw new Error("Blob 迁移 scope 无效。")
          const blob = selectBlob.get(row.scope, id) as { bytes: number | bigint } | undefined
          if (blob === undefined) throw new Error("Blob 迁移引用不存在或不属于记录所在的 scope。")
          if (seen.has(id)) continue
          seen.add(id)
          if (!previousBlobBytes.has(row.scope)) previousBlobBytes.set(row.scope, Number((blobBytes.get(row.scope) as { used: number | bigint }).used))
          const originalBytes = Number(blob.bytes)
          const maxBytes = operation.type === "spliceBlobBytes" ? 10 * 1024 * 1024 : 64 * 1024
          if (!Number.isSafeInteger(originalBytes) || originalBytes < 1 || originalBytes > maxBytes) throw new Error("Blob 迁移文件大小无效或超过上限。")
          processedBlobBytes += originalBytes
          if (processedBlobBytes > 16 * 1024 * 1024) throw new Error("Blob 迁移内容超过 16 MiB 上限。")
          const filename = path.join(blobDirectory, id)
          const { contents, identity } = readMigrationBlob(filename, originalBytes)
          let encoded: Buffer
          if (operation.type === "spliceBlobBytes") {
            const expected = Buffer.from(operation.expectedBase64, "base64")
            const replacement = Buffer.from(operation.replacementBase64, "base64")
            const end = operation.offset + expected.byteLength
            if (expected.byteLength === 0 || end > contents.byteLength || !contents.subarray(operation.offset, end).equals(expected)) throw new Error("二进制 Blob 迁移原字节不匹配。")
            if (expected.equals(replacement)) continue
            const nextBytes = contents.byteLength - expected.byteLength + replacement.byteLength
            if (nextBytes > maxBytes || processedBlobBytes + nextBytes > 16 * 1024 * 1024) throw new Error("二进制 Blob 迁移内容超过上限。")
            encoded = Buffer.concat([contents.subarray(0, operation.offset), replacement, contents.subarray(end)], nextBytes)
          } else {
            const value = parseMigrationJsonBlob(contents)
            if (operation.type === "renameBlobJsonField") {
              if (!Object.hasOwn(value, operation.from)) continue
              if (Object.hasOwn(value, operation.to)) throw new Error("Blob 迁移目标字段已存在。")
              value[operation.to] = value[operation.from]
              delete value[operation.from]
            } else if (operation.type === "removeBlobJsonField") {
              if (!Object.hasOwn(value, operation.field)) continue
              delete value[operation.field]
            } else {
              if (Object.hasOwn(value, operation.field)) continue
              value[operation.field] = operation.value
            }
            if (!isServiceJson(value)) throw new Error("迁移后的 Blob 超出 JSON 大小或深度限制。")
            encoded = Buffer.from(JSON.stringify(value), "utf8")
          }
          processedBlobBytes += encoded.byteLength
          if (processedBlobBytes > 16 * 1024 * 1024) throw new Error("Blob 迁移内容超过 16 MiB 上限。")
          replaceMigrationBlob(filename, encoded, identity)
          updateBlob.run(encoded.byteLength, row.scope, id)
        }
        continue
      }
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
    for (const [namespace, previous] of previousKvBytes) {
      const next = Number((kvBytes.get(namespace) as { used: number | bigint }).used)
      if (next > 256 * 1024 && next > previous) throw new Error("迁移后的 KV 数据超出 scope 配额。")
    }
    for (const [namespace, previous] of previousBlobBytes) {
      const next = Number((blobBytes.get(namespace) as { used: number | bigint }).used)
      if (next > 10 * 1024 * 1024 && next > previous) throw new Error("迁移后的 Blob 数据超出 scope 配额。")
    }
    db.exec("COMMIT")
  } catch (error) { db.exec("ROLLBACK"); throw error }
}

const validScopeId = (value: unknown): value is string => typeof value === "string" && value !== "" && !value.includes("\u0000") && Buffer.from(value, "utf8").toString("utf8") === value

const sameBlobIdentity = (left: Stats, right: Stats): boolean => right.isFile() && right.nlink === 1 && left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs

const readMigrationBlob = (filename: string, bytes: number): { contents: Buffer; identity: Stats } => {
  if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0 || typeof constants.O_NONBLOCK !== "number" || constants.O_NONBLOCK === 0) throw new Error("当前平台不支持安全读取 Blob 迁移文件。")
  const file = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let identity: Stats
  let contents: Buffer
  try {
    identity = fstatSync(file)
    if (!identity.isFile() || identity.nlink !== 1 || identity.size !== bytes) throw new Error("Blob 文件类型或长度与元数据不一致。")
    contents = Buffer.alloc(bytes + 1)
    let used = 0
    while (used < contents.length) {
      const read = readSync(file, contents, used, contents.length - used, null)
      if (read === 0) break
      used += read
    }
    if (used !== bytes || !sameBlobIdentity(identity, fstatSync(file))) throw new Error("Blob 迁移读取期间文件发生变化。")
    contents = contents.subarray(0, used)
  } finally { closeSync(file) }
  return { contents, identity }
}

const parseMigrationJsonBlob = (contents: Buffer): Record<string, unknown> => {
  let value: unknown
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents)) as unknown }
  catch { throw new Error("Blob 迁移仅支持 UTF-8 JSON object。") }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !isServiceJson(value)) throw new Error("Blob 迁移仅支持有限大小和深度的 JSON object。")
  return value as Record<string, unknown>
}

const replaceMigrationBlob = (filename: string, contents: Uint8Array, identity: Stats): void => {
  const temporary = `${filename}.${randomUUID()}.tmp`
  let created = false
  try {
    const file = openSync(temporary, "wx", 0o600)
    created = true
    try { writeFileSync(file, contents) } finally { closeSync(file) }
    if (!sameBlobIdentity(identity, lstatSync(filename))) throw new Error("Blob 迁移写入前文件发生变化。")
    renameSync(temporary, filename)
    created = false
  } finally { if (created) { try { unlinkSync(temporary) } catch { /* 快照恢复会清理遗留文件。 */ } } }
}

const assertConversationNamespace = (scope: string): void => {
  const legacy = "conversation:"
  const current = "conversation-v2:"
  if (scope.startsWith(legacy)) {
    const ids = scope.slice(legacy.length).split(":")
    if (ids.length === 2 && ids.every(validScopeId)) return
    throw new Error("旧版 conversation scope 有歧义，拒绝自动迁移。")
  }
  if (scope.startsWith(current)) {
    let ids: unknown
    try { ids = JSON.parse(scope.slice(current.length)) as unknown } catch { throw new Error("conversation scope 格式无效。") }
    if (Array.isArray(ids) && ids.length === 2 && ids.every(validScopeId) && ids.some(id => id.includes(":")) && `${current}${JSON.stringify(ids)}` === scope) return
  }
  throw new Error("conversation scope 格式无效。")
}
