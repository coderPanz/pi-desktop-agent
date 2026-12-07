import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rm, unlink } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"

import type { JsonValue } from "@earendil-works/chord"
import type { SubappConditionalBatchResult, SubappRecordCondition, SubappRecordEventTransactionResult, SubappRecordFilter, SubappRecordModel, SubappRecordMutation, SubappRecordPage, SubappRecordQuery, SubappRecordTransactionResult, SubappStorageEventTransactionResult, SubappStorageTransactionAction, SubappStorageTransactionCondition, SubappStorageTransactionResult, SubappTransactionalEvent } from "@pi/shared-types"

import { isServiceJson, matchesServiceSchema } from "./service-schema.ts"
import { validateRecordModels } from "./record-models.ts"

export type StorageScope = "installation" | "workspace" | "conversation" | "ephemeral"

export interface StorageContext {
  installationId: string
  workspaceId?: string
  conversationId?: string
}

export interface StorageBrokerQuotas {
  maxKvBytesPerScope: number
  maxRecordsPerScope: number
  maxRecordBytesPerScope: number
  maxBlobBytesPerScope: number
}

export class StorageDeniedError extends Error {
  readonly code = "storage_denied"
  constructor(message: string) {
    super(message)
    this.name = "StorageDeniedError"
  }
}

export class StorageQuotaError extends Error {
  readonly code = "storage_quota_exceeded"
  constructor(message: string) {
    super(message)
    this.name = "StorageQuotaError"
  }
}

const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const defaultQuotas: StorageBrokerQuotas = {
  maxKvBytesPerScope: 256 * 1024,
  maxRecordsPerScope: 1_000,
  maxRecordBytesPerScope: 10 * 1024 * 1024,
  maxBlobBytesPerScope: 10 * 1024 * 1024,
}

/**
 * Host 管理的 Subapp 数据 Broker。Subapp 永远只接收 key / record / blob ID，不接触 SQLite 或真实路径。
 * package code 与 installation data 根目录由构造参数分离，升级 package 不会触碰此处数据。
 */
export class StorageBroker {
  readonly #installationId: string
  readonly #blobDirectory: string
  readonly #database: DatabaseSync
  readonly #quotas: StorageBrokerQuotas
  readonly #ephemeralKv = new Map<string, Map<string, string>>()
  readonly #ephemeralRecords = new Map<string, Map<string, Map<string, string>>>()
  readonly #ephemeralBlobs = new Map<string, Map<string, Uint8Array>>()
  readonly #pendingBlobBytes = new Map<string, number>()
  #failed = false
  #models: readonly SubappRecordModel[] = []

  private constructor(input: {
    installationId: string
    dataDirectory: string
    database: DatabaseSync
    quotas: StorageBrokerQuotas
  }) {
    this.#installationId = input.installationId
    this.#blobDirectory = path.join(input.dataDirectory, "blobs")
    this.#database = input.database
    this.#quotas = input.quotas
  }

  static async open(input: {
    dataRoot: string
    installationId: string
    quotas?: Partial<StorageBrokerQuotas>
  }): Promise<StorageBroker> {
    assertInstallationId(input.installationId)
    const dataDirectory = path.join(path.resolve(input.dataRoot), "installations", input.installationId, "data")
    await mkdir(dataDirectory, { recursive: true })
    await mkdir(path.join(dataDirectory, "blobs"), { recursive: true })
    const database = new DatabaseSync(path.join(dataDirectory, "storage.sqlite"))
    database.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS records (
        scope TEXT NOT NULL,
        collection TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (scope, collection, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS blobs (
        scope TEXT NOT NULL,
        id TEXT NOT NULL PRIMARY KEY,
        bytes INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS event_outbox (
        name TEXT NOT NULL,
        event_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        data TEXT NOT NULL,
        result TEXT NOT NULL,
        job_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        PRIMARY KEY (name, event_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS storage_revision (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL CHECK (revision >= 0 AND revision <= 9007199254740991)
      ) STRICT;
      INSERT OR IGNORE INTO storage_revision (id, revision) VALUES (1, 0);
    `)
    // SQLite 触发器也覆盖其他连接和升级迁移，避免应用回调漏掉中间写入或 ABA 变化。
    for (const table of ["kv", "records"] as const) for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) database.exec(`
      CREATE TRIGGER IF NOT EXISTS subapp_revision_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table}
      BEGIN
        UPDATE storage_revision SET revision = revision + 1 WHERE id = 1;
        SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'storage revision unavailable') END;
      END;
    `)
    return new StorageBroker({
      installationId: input.installationId,
      dataDirectory,
      database,
      quotas: { ...defaultQuotas, ...input.quotas },
    })
  }

  async close(): Promise<void> {
    this.#database.close()
  }

  /** 运行应用前检查历史数据；配置失败时保留先前约束。 */
  configureModels(models: readonly SubappRecordModel[]): void {
    if (models.length > 0) validateRecordModels(models)
    const scopes = this.#database.prepare("SELECT DISTINCT scope FROM records").all() as unknown as { scope: string }[]
    for (const { scope } of scopes) this.#validateModels(scope, models)
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      for (const model of models) for (const field of model.indexes ?? []) {
        const index = createHash("sha256").update(field).digest("hex").slice(0, 24)
        this.#database.exec(`CREATE INDEX IF NOT EXISTS subapp_record_${index} ON records (scope, collection, json_extract(value, '$.${field}'))`)
      }
      this.#database.exec("COMMIT")
    } catch (error) {
      try { this.#database.exec("ROLLBACK") }
      catch (rollbackError) {
        this.#failed = true
        throw new AggregateError([error, rollbackError], "记录索引事务回滚失败，存储已停用。")
      }
      throw error
    }
    this.#models = models
  }

  static async deleteInstallationData(dataRoot: string, installationId: string): Promise<void> {
    assertInstallationId(installationId)
    const dataDirectory = path.join(path.resolve(dataRoot), "installations", installationId, "data")
    await rm(dataDirectory, { recursive: true, force: true })
  }

  getKv(context: StorageContext, scope: StorageScope, key: string): JsonValue | undefined {
    const namespace = this.#namespace(context, scope)
    assertKey(key)
    if (scope === "ephemeral") {
      const value = this.#ephemeralKv.get(namespace)?.get(key)
      return value === undefined ? undefined : parseValue(value)
    }
    const row = this.#database.prepare("SELECT value FROM kv WHERE scope = ? AND key = ?").get(namespace, key) as { value: string } | undefined
    return row === undefined ? undefined : parseValue(row.value)
  }

  setKv(context: StorageContext, scope: StorageScope, key: string, value: JsonValue): void {
    const namespace = this.#namespace(context, scope)
    assertKey(key)
    const encoded = JSON.stringify(value)
    if (scope === "ephemeral") {
      const values = this.#ephemeralKv.get(namespace) ?? new Map<string, string>()
      const used = [...values.values()].reduce((sum, item) => sum + Buffer.byteLength(item, "utf8"), 0)
      const next = used - Buffer.byteLength(values.get(key) ?? "", "utf8") + Buffer.byteLength(encoded, "utf8")
      if (next > this.#quotas.maxKvBytesPerScope) throw new StorageQuotaError("KV 写入超过当前 scope 的配额。")
      values.set(key, encoded)
      this.#ephemeralKv.set(namespace, values)
      return
    }
    const current = this.#database.prepare("SELECT value FROM kv WHERE scope = ? AND key = ?").get(namespace, key) as { value: string } | undefined
    const used = this.#sumBytes("kv", namespace)
    const next = used - Buffer.byteLength(current?.value ?? "", "utf8") + Buffer.byteLength(encoded, "utf8")
    if (next > this.#quotas.maxKvBytesPerScope)
      throw new StorageQuotaError("KV 写入超过当前 scope 的配额。")
    this.#database.prepare("INSERT OR REPLACE INTO kv (scope, key, value) VALUES (?, ?, ?)").run(namespace, key, encoded)
  }

  deleteKv(context: StorageContext, scope: StorageScope, key: string): boolean {
    const namespace = this.#namespace(context, scope)
    assertKey(key)
    if (scope === "ephemeral") return this.#ephemeralKv.get(namespace)?.delete(key) ?? false
    return Number(this.#database.prepare("DELETE FROM kv WHERE scope = ? AND key = ?").run(namespace, key).changes) > 0
  }

  getRecord(context: StorageContext, scope: StorageScope, collection: string, key: string): { key: string; value: JsonValue } | undefined {
    const namespace = this.#namespace(context, scope)
    assertKey(collection)
    assertKey(key)
    const encoded = scope === "ephemeral"
      ? this.#ephemeralRecords.get(namespace)?.get(collection)?.get(key)
      : (this.#database.prepare("SELECT value FROM records WHERE scope = ? AND collection = ? AND key = ?").get(namespace, collection, key) as { value: string } | undefined)?.value
    return encoded === undefined ? undefined : { key, value: parseValue(encoded) }
  }

  putRecord(context: StorageContext, scope: StorageScope, collection: string, key: string, value: JsonValue): void {
    const namespace = this.#namespace(context, scope)
    if (this.#models.length > 0) {
      this.#withRecordTransaction(scope, namespace, () => this.#putRecord(scope, namespace, collection, key, value))
      return
    }
    this.#putRecord(scope, namespace, collection, key, value)
  }

  #putRecord(scope: StorageScope, namespace: string, collection: string, key: string, value: JsonValue): void {
    assertKey(collection)
    assertKey(key)
    const encoded = JSON.stringify(value)
    if (scope === "ephemeral") {
      const collections = this.#ephemeralRecords.get(namespace) ?? new Map<string, Map<string, string>>()
      const records = collections.get(collection) ?? new Map<string, string>()
      const count = [...collections.values()].reduce((sum, items) => sum + items.size, 0)
      if (!records.has(key) && count >= this.#quotas.maxRecordsPerScope) throw new StorageQuotaError("Records 数量超过当前 scope 的配额。")
      const used = [...collections.values()].reduce((sum, items) => sum + [...items.values()].reduce((total, item) => total + Buffer.byteLength(item, "utf8"), 0), 0)
      this.#checkRecordBytes(used, records.get(key), encoded)
      records.set(key, encoded)
      collections.set(collection, records)
      this.#ephemeralRecords.set(namespace, collections)
      return
    }
    const current = this.#database.prepare("SELECT value FROM records WHERE scope = ? AND collection = ? AND key = ?").get(namespace, collection, key) as { value: string } | undefined
    if (current === undefined && this.#recordCount(namespace) >= this.#quotas.maxRecordsPerScope)
      throw new StorageQuotaError("Records 数量超过当前 scope 的配额。")
    const used = this.#database.prepare("SELECT COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS used FROM records WHERE scope = ?").get(namespace) as { used: number | bigint }
    this.#checkRecordBytes(Number(used.used), current?.value, encoded)
    this.#database.prepare("INSERT OR REPLACE INTO records (scope, collection, key, value) VALUES (?, ?, ?, ?)")
      .run(namespace, collection, key, encoded)
  }

  batchRecords(context: StorageContext, scope: StorageScope, input: unknown): void {
    const namespace = this.#namespace(context, scope)
    const operations = parseRecordMutations(input)
    this.#withRecordTransaction(scope, namespace, () => this.#applyRecordMutations(scope, namespace, operations))
  }

  conditionalBatchRecords(context: StorageContext, scope: StorageScope, conditionsInput: unknown, operationsInput: unknown): SubappConditionalBatchResult {
    const namespace = this.#namespace(context, scope)
    if (!isServiceJson({ conditions: conditionsInput, operations: operationsInput })) throw new StorageDeniedError("Records 条件批量请求必须为不超过 64 KiB 的 JSON。")
    const conditions = parseRecordConditions(conditionsInput)
    const operations = parseRecordMutations(operationsInput)
    if (conditions.length + operations.length > 100) throw new StorageDeniedError("Records 条件和操作合计不能超过 100 项。")
    return this.#withRecordTransaction(scope, namespace, () => {
      for (const [index, condition] of conditions.entries()) {
        const record = this.getRecord(context, scope, condition.collection, condition.key)
        if (condition.exists ? record === undefined || !isDeepStrictEqual(record.value, parseValue(JSON.stringify(condition.value))) : record !== undefined)
          return { ok: false, conflictIndex: index }
      }
      this.#applyRecordMutations(scope, namespace, operations)
      return { ok: true }
    })
  }

  transactionRecords(context: StorageContext, scope: StorageScope, conditionsInput: unknown, actionsInput: unknown): SubappRecordTransactionResult {
    return this.#transactionRecords(context, scope, conditionsInput, actionsInput, false) as SubappRecordTransactionResult
  }

  transactionRecordsAndEmit(context: StorageContext, conditionsInput: unknown, actionsInput: unknown, event: SubappTransactionalEvent): SubappRecordEventTransactionResult {
    return this.#transactionRecords(context, "installation", conditionsInput, actionsInput, false, event) as SubappRecordEventTransactionResult
  }

  transactionStorage(context: StorageContext, conditionsInput: unknown, actionsInput: unknown): SubappStorageTransactionResult {
    return this.#transactionRecords(context, "installation", conditionsInput, actionsInput, true)
  }

  transactionStorageAndEmit(context: StorageContext, conditionsInput: unknown, actionsInput: unknown, event: SubappTransactionalEvent): SubappStorageEventTransactionResult {
    return this.#transactionRecords(context, "installation", conditionsInput, actionsInput, true, event) as SubappStorageEventTransactionResult
  }

  storageRevision(context: StorageContext): number {
    this.#namespace(context, "installation")
    return this.#readStorageRevision()
  }

  transactionStorageAtRevision(context: StorageContext, revision: unknown, actionsInput: unknown): { ok: boolean } {
    const parsed = parseCallbackTransaction(revision, actionsInput)
    const result = this.#transactionRecords(context, "installation", [], parsed.actions, true, undefined, parsed.revision)
    return { ok: result.ok }
  }

  transactionStorageAtRevisionAndEmit(context: StorageContext, revision: unknown, actionsInput: unknown, event: SubappTransactionalEvent): SubappStorageEventTransactionResult {
    const parsed = parseCallbackTransaction(revision, actionsInput)
    return this.#transactionRecords(context, "installation", [], parsed.actions, true, event, parsed.revision) as SubappStorageEventTransactionResult
  }

  queryStorageAtRevision(context: StorageContext, revision: unknown, actionsInput: unknown, collection: unknown, options: unknown): { ok: true; page: SubappRecordPage } | { ok: false } {
    const parsed = parseCallbackTransaction(revision, actionsInput)
    const query = { type: "query", collection, ...(options === undefined ? {} : { options }) }
    const result = this.#transactionRecords(context, "installation", [], [...parsed.actions, query], true, undefined, parsed.revision, true)
    if (!result.ok) return { ok: false }
    const last = result.results.at(-1)
    if (last === null || last === undefined || !("page" in last)) throw new StorageDeniedError("回调事务查询结果无效。")
    return { ok: true, page: last.page }
  }

  #readStorageRevision(): number {
    const row = this.#database.prepare("SELECT revision FROM storage_revision WHERE id = 1").get() as { revision: number } | undefined
    if (row === undefined || !Number.isSafeInteger(row.revision) || row.revision < 0) throw new StorageDeniedError("存储事务版本不可用。")
    return row.revision
  }

  #transactionRecords(context: StorageContext, scope: StorageScope, conditionsInput: unknown, actionsInput: unknown, allowKv: boolean, event?: SubappTransactionalEvent, expectedRevision?: number, preview = false): SubappStorageTransactionResult | SubappStorageEventTransactionResult {
    if (preview && (scope !== "installation" || event !== undefined || expectedRevision === undefined)) throw new StorageDeniedError("存储事务预览参数无效。")
    const namespace = this.#namespace(context, scope)
    if (!isServiceJson({ conditions: conditionsInput, actions: actionsInput, ...(event === undefined ? {} : { event }) })) throw new StorageDeniedError("Records 事务请求必须为不超过 64 KiB 的 JSON。")
    const conditions = parseTransactionConditions(conditionsInput, allowKv)
    const actions = parseTransactionActions(actionsInput, allowKv, expectedRevision !== undefined)
    if (conditions.length + actions.length > 100) throw new StorageDeniedError("Records 事务条件和操作合计不能超过 100 项。")
    const requestHash = event === undefined ? undefined : createHash("sha256").update(JSON.stringify({ conditions: conditionsInput, actions: actionsInput, event })).digest("hex")
    return this.#withRecordTransaction(scope, namespace, () => {
      if (event !== undefined) {
        const existing = this.#database.prepare("SELECT request_hash, result FROM event_outbox WHERE name = ? AND event_id = ?").get(event.name, event.eventId) as { request_hash: string; result: string } | undefined
        if (existing !== undefined) {
          if (existing.request_hash !== requestHash) throw new StorageDeniedError("事件 ID 已用于不同的事务请求。")
          return JSON.parse(existing.result) as SubappStorageEventTransactionResult
        }
      }
      // 已提交事件的重试必须先返回原结果；只有新请求才检查回调读取的版本。
      if (expectedRevision !== undefined && this.#readStorageRevision() !== expectedRevision) return { ok: false, conflictIndex: -1 }
      for (const [index, condition] of conditions.entries()) {
        const value = "type" in condition
          ? this.getKv(context, scope, condition.key)
          : this.getRecord(context, scope, condition.collection, condition.key)?.value
        if (condition.exists ? value === undefined || !isDeepStrictEqual(value, parseValue(JSON.stringify(condition.value))) : value !== undefined)
          return { ok: false, conflictIndex: index }
      }
      const results: Extract<SubappStorageTransactionResult, { ok: true }>["results"][number][] = []
      let bytes = 0
      for (const action of actions) {
        let result: (typeof results)[number] = null
        if (action.type === "get") result = { record: this.getRecord(context, scope, action.collection, action.key) ?? null }
        else if (action.type === "query") result = { page: this.queryRecords(context, scope, action.collection, action.options) }
        else if (action.type === "kv.get") {
          const value = this.getKv(context, scope, action.key)
          result = { kv: value === undefined ? { exists: false } : { exists: true, value } }
        } else if (action.type === "kv.set") this.setKv(context, scope, action.key, action.value as JsonValue)
        else if (action.type === "kv.delete") this.deleteKv(context, scope, action.key)
        else this.#applyRecordMutations(scope, namespace, [action])
        bytes += Buffer.byteLength(JSON.stringify(result), "utf8")
        if (bytes > 1024 * 1024) throw new StorageDeniedError("Records 事务读取结果超过 1 MiB。")
        results.push(result)
      }
      if (event === undefined) return { ok: true, results }
      const now = Date.now()
      this.#database.prepare("DELETE FROM event_outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?").run(now - 7 * 24 * 60 * 60 * 1_000)
      const usage = this.#database.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(delivered_at IS NULL), 0) AS pending, COALESCE(SUM(length(CAST(data AS BLOB)) + length(CAST(result AS BLOB))), 0) AS bytes FROM event_outbox").get() as { count: number; pending: number; bytes: number }
      const jobId = randomUUID()
      const result = { ok: true as const, results, jobId }
      const data = JSON.stringify(event.data)
      const encoded = JSON.stringify(result)
      if (Number(usage.count) >= 1_000 || Number(usage.pending) >= 128 || Number(usage.bytes) + Buffer.byteLength(data) + Buffer.byteLength(encoded) > 4 * 1024 * 1024)
        throw new StorageQuotaError("事务事件队列或保留记录已达到上限。")
      this.#database.prepare("INSERT INTO event_outbox (name, event_id, request_hash, data, result, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(event.name, event.eventId, requestHash!, data, encoded, jobId, now)
      return result
    }, preview)
  }

  pendingEvents(): readonly (SubappTransactionalEvent & { jobId: string })[] {
    this.#namespace({ installationId: this.#installationId }, "installation")
    const rows = this.#database.prepare("SELECT name, event_id, data, job_id FROM event_outbox WHERE delivered_at IS NULL ORDER BY created_at, job_id").all() as unknown as { name: string; event_id: string; data: string; job_id: string }[]
    return rows.map(row => ({ name: row.name, eventId: row.event_id, data: JSON.parse(row.data) as Record<string, unknown>, jobId: row.job_id }))
  }

  markEventDelivered(jobId: string): void {
    this.#namespace({ installationId: this.#installationId }, "installation")
    this.#database.prepare("UPDATE event_outbox SET delivered_at = ? WHERE job_id = ? AND delivered_at IS NULL").run(Date.now(), jobId)
  }

  hasPendingEvent(jobId: string): boolean {
    this.#namespace({ installationId: this.#installationId }, "installation")
    return this.#database.prepare("SELECT 1 FROM event_outbox WHERE job_id = ? AND delivered_at IS NULL").get(jobId) !== undefined
  }

  #applyRecordMutations(scope: StorageScope, namespace: string, operations: readonly SubappRecordMutation[]): void {
    for (const operation of operations) {
      if (operation.type === "put") this.#putRecord(scope, namespace, operation.collection, operation.key, operation.value as JsonValue)
      else if (scope === "ephemeral") this.#ephemeralRecords.get(namespace)?.get(operation.collection)?.delete(operation.key)
      else this.#database.prepare("DELETE FROM records WHERE scope = ? AND collection = ? AND key = ?").run(namespace, operation.collection, operation.key)
    }
  }

  #withRecordTransaction<T>(scope: StorageScope, namespace: string, apply: () => T, preview = false): T {
    if (scope === "ephemeral") {
      const previous = this.#ephemeralRecords.get(namespace)
      const copy = new Map([...previous ?? []].map(([collection, records]) => [collection, new Map(records)]))
      this.#ephemeralRecords.set(namespace, copy)
      try { const result = apply(); this.#validateModels(namespace, this.#models, true); return result }
      catch (error) {
        if (previous === undefined) this.#ephemeralRecords.delete(namespace)
        else this.#ephemeralRecords.set(namespace, previous)
        throw error
      }
    }
    this.#database.exec("BEGIN IMMEDIATE")
    let result: T
    try {
      result = apply()
      if (!preview) { this.#validateModels(namespace, this.#models); this.#database.exec("COMMIT"); return result }
    }
    catch (error) {
      try { this.#database.exec("ROLLBACK") }
      catch (rollbackError) {
        this.#failed = true
        throw new AggregateError([error, rollbackError], "Records 事务回滚失败，存储已停用；提交状态需要检查。")
      }
      throw error
    }
    // 查询预览仅在短事务中重放写入，始终回滚；失败后不能继续使用该连接。
    try { this.#database.exec("ROLLBACK") }
    catch (error) { this.#failed = true; throw new AggregateError([error], "回调事务查询回滚失败，存储已停用。") }
    return result
  }

  #validateModels(namespace: string, models: readonly SubappRecordModel[], ephemeral = false): void {
    if (models.length === 0) return
    const rows = ephemeral
      ? [...(this.#ephemeralRecords.get(namespace) ?? [])].flatMap(([collection, records]) => [...records].map(([key, value]) => ({ collection, key, value })))
      : this.#database.prepare("SELECT collection, key, value FROM records WHERE scope = ?").all(namespace) as unknown as { collection: string; key: string; value: string }[]
    const byCollection = new Map(models.map(model => [model.collection, model]))
    const keys = new Map<string, Set<string>>()
    for (const row of rows) {
      const collection = keys.get(row.collection) ?? new Set<string>()
      collection.add(row.key)
      keys.set(row.collection, collection)
    }
    for (const row of rows) {
      const model = byCollection.get(row.collection)
      if (model === undefined) continue
      const value: unknown = parseValue(row.value)
      if (!matchesServiceSchema(value, model.schema)) throw new StorageDeniedError(`集合 ${row.collection} 的记录不符合模型约束。`)
      const fields = value as Record<string, unknown>
      if (model.keyField !== undefined && fields[model.keyField] !== row.key) throw new StorageDeniedError(`集合 ${row.collection} 的记录键不符合模型约束。`)
      for (const reference of model.references ?? []) {
        if (!Object.hasOwn(fields, reference.field)) continue
        const target = fields[reference.field]
        if (typeof target !== "string" || !keys.get(reference.collection)?.has(target)) throw new StorageDeniedError(`集合 ${row.collection} 的引用 ${reference.field} 无效。`)
      }
    }
  }

  listRecords(context: StorageContext, scope: StorageScope, collection: string): ReadonlyArray<{ key: string; value: JsonValue }> {
    const namespace = this.#namespace(context, scope)
    assertKey(collection)
    if (scope === "ephemeral") {
      return [...(this.#ephemeralRecords.get(namespace)?.get(collection) ?? new Map())]
        .map(([key, value]) => ({ key, value: parseValue(value) }))
    }
    const rows = this.#database.prepare("SELECT key, value FROM records WHERE scope = ? AND collection = ? ORDER BY key")
      .all(namespace, collection) as unknown as ReadonlyArray<{ key: string; value: string }>
    return rows.map(row => ({ key: row.key, value: parseValue(row.value) }))
  }

  queryRecords(context: StorageContext, scope: StorageScope, collection: string, input: unknown): { records: ReadonlyArray<{ key: string; value: JsonValue }>; nextCursor?: string } {
    const namespace = this.#namespace(context, scope)
    assertKey(collection)
    const { limit = 50, after, filters = [] } = parseRecordQuery(input)
    let rows: ReadonlyArray<{ key: string; value: string }>
    if (scope === "ephemeral") {
      rows = [...(this.#ephemeralRecords.get(namespace)?.get(collection) ?? new Map())]
        .filter(([key, value]) => (after === undefined || Buffer.compare(Buffer.from(key), Buffer.from(after)) > 0) && matchesRecordFilters(parseValue(value), filters))
        .sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
        .slice(0, limit + 1).map(([key, value]) => ({ key, value }))
    } else {
      const conditions = ["scope = ?", "collection = ?"]
      const parameters: (string | number)[] = [namespace, collection]
      if (after !== undefined) { conditions.push("key > ?"); parameters.push(after) }
      if (filters.length > 0) conditions.push("json_type(value) = 'object'")
      for (const filter of filters) {
        if (this.#models.find(model => model.collection === collection)?.indexes?.includes(filter.field)) {
          const target = `json_extract(value, '$.${filter.field}')`
          const type = `json_type(value, '$.${filter.field}')`
          if ("equals" in filter) {
            const value = filter.equals
            if (value === null || typeof value === "boolean") conditions.push(`${type} = '${value === null ? "null" : value ? "true" : "false"}'`)
            else {
              conditions.push(`${type} ${typeof value === "number" ? "IN ('integer', 'real')" : "= 'text'"} AND ${target} = ?`)
              parameters.push(value)
            }
          } else {
            const range = numericRange(filter)
            conditions.push(`${type} IN ('integer', 'real') AND ${target} ${range.operator} ?`)
            parameters.push(range.value)
          }
          continue
        }
        parameters.push(filter.field)
        if ("equals" in filter) {
          const value = filter.equals
          const type = value === null ? "null" : typeof value === "boolean" ? (value ? "true" : "false") : typeof value === "string" ? "text" : "number"
          const comparison = type === "number" ? "item.type IN ('integer', 'real') AND item.value = ?" : type === "text" ? "item.type = 'text' AND item.value = ?" : `item.type = '${type}'`
          conditions.push(`EXISTS (SELECT 1 FROM json_each(records.value) AS item WHERE item.key = ? AND ${comparison})`)
          if (typeof value === "string" || typeof value === "number") parameters.push(value)
        } else {
          const { operator, value } = numericRange(filter)
          conditions.push(`EXISTS (SELECT 1 FROM json_each(records.value) AS item WHERE item.key = ? AND item.type IN ('integer', 'real') AND item.value ${operator} ?)`)
          parameters.push(value)
        }
      }
      rows = this.#database.prepare(`SELECT key, value FROM records WHERE ${conditions.join(" AND ")} ORDER BY key LIMIT ?`)
        .all(...parameters, limit + 1) as unknown as ReadonlyArray<{ key: string; value: string }>
    }
    const records = rows.slice(0, limit).map(row => ({ key: row.key, value: parseValue(row.value) }))
    return rows.length > limit ? { records, nextCursor: records[records.length - 1]!.key } : { records }
  }

  async putBlob(context: StorageContext, scope: StorageScope, bytes: Uint8Array): Promise<{ id: string; bytes: number }> {
    const namespace = this.#namespace(context, scope)
    if (bytes.byteLength === 0) throw new StorageDeniedError("不允许写入空 Blob。")
    if (scope === "ephemeral") {
      const id = randomUUID()
      const blobs = this.#ephemeralBlobs.get(namespace) ?? new Map<string, Uint8Array>()
      const used = [...blobs.values()].reduce((sum, blob) => sum + blob.byteLength, 0)
      if (used + bytes.byteLength > this.#quotas.maxBlobBytesPerScope) throw new StorageQuotaError("Blob 写入超过当前 scope 的配额。")
      blobs.set(id, bytes.slice())
      this.#ephemeralBlobs.set(namespace, blobs)
      return { id, bytes: bytes.byteLength }
    }
    const pending = this.#pendingBlobBytes.get(namespace) ?? 0
    if (this.#sumBytes("blobs", namespace) + pending + bytes.byteLength > this.#quotas.maxBlobBytesPerScope)
      throw new StorageQuotaError("Blob 写入超过当前 scope 的配额。")
    const contents = bytes.slice()
    const size = contents.byteLength
    // 异步文件写入前预留配额，避免同一 installation 的并发请求同时越过上限。
    this.#pendingBlobBytes.set(namespace, pending + size)
    const id = randomUUID()
    const filename = path.join(this.#blobDirectory, id)
    let created = false
    try {
      const file = await open(filename, "wx")
      created = true
      try { await file.writeFile(contents) } finally { await file.close() }
      this.#database.prepare("INSERT INTO blobs (scope, id, bytes) VALUES (?, ?, ?)").run(namespace, id, size)
      return { id, bytes: size }
    } catch (error) {
      if (created) await unlink(filename).catch(() => undefined)
      throw error
    } finally {
      const remaining = (this.#pendingBlobBytes.get(namespace) ?? 0) - size
      if (remaining === 0) this.#pendingBlobBytes.delete(namespace)
      else this.#pendingBlobBytes.set(namespace, remaining)
    }
  }

  async getBlob(context: StorageContext, scope: StorageScope, id: string): Promise<Uint8Array | undefined> {
    const namespace = this.#namespace(context, scope)
    assertBlobId(id)
    if (scope === "ephemeral") return this.#ephemeralBlobs.get(namespace)?.get(id)?.slice()
    const row = this.#database.prepare("SELECT id FROM blobs WHERE scope = ? AND id = ?").get(namespace, id) as { id: string } | undefined
    if (row === undefined) return undefined
    return new Uint8Array(await readFile(path.join(this.#blobDirectory, row.id)))
  }

  async deleteBlob(context: StorageContext, scope: StorageScope, id: string): Promise<boolean> {
    const namespace = this.#namespace(context, scope)
    assertBlobId(id)
    if (scope === "ephemeral") return this.#ephemeralBlobs.get(namespace)?.delete(id) ?? false
    const row = this.#database.prepare("SELECT id FROM blobs WHERE scope = ? AND id = ?").get(namespace, id) as { id: string } | undefined
    if (row === undefined) return false
    this.#database.prepare("DELETE FROM blobs WHERE scope = ? AND id = ?").run(namespace, id)
    await unlink(path.join(this.#blobDirectory, row.id)).catch(() => undefined)
    return true
  }

  #namespace(context: StorageContext, scope: StorageScope): string {
    if (this.#failed) throw new StorageDeniedError("Storage Broker 已失效，请重新启动宿主。")
    if (context.installationId !== this.#installationId)
      throw new StorageDeniedError("Storage context 不属于当前 installation。")
    switch (scope) {
      case "installation":
        return "installation"
      case "workspace":
        if (context.workspaceId === undefined || context.workspaceId === "")
          throw new StorageDeniedError("workspace scope 需要可信 workspaceId。")
        assertScopeId(context.workspaceId)
        return `workspace:${context.workspaceId}`
      case "conversation":
        if (context.workspaceId === undefined || context.conversationId === undefined || context.workspaceId === "" || context.conversationId === "")
          throw new StorageDeniedError("conversation scope 需要可信 workspaceId 与 conversationId。")
        assertScopeId(context.workspaceId)
        assertScopeId(context.conversationId)
        if (!context.workspaceId.includes(":") && !context.conversationId.includes(":"))
          return `conversation:${context.workspaceId}:${context.conversationId}`
        return this.#ambiguousConversationNamespace(context.workspaceId, context.conversationId)
      case "ephemeral":
        if (context.workspaceId !== undefined) assertScopeId(context.workspaceId)
        if (context.conversationId !== undefined) assertScopeId(context.conversationId)
        return `ephemeral:${JSON.stringify([context.workspaceId ?? null, context.conversationId ?? null])}`
    }
  }

  #ambiguousConversationNamespace(workspaceId: string, conversationId: string): string {
    const legacy = `conversation:${workspaceId}:${conversationId}`
    // 旧格式无法判断冒号属于哪个 ID；发现已有数据时不能自动归属或覆盖。
    const existing = this.#database.prepare(`
      SELECT 1 FROM kv WHERE scope = ?
      UNION ALL SELECT 1 FROM records WHERE scope = ?
      UNION ALL SELECT 1 FROM blobs WHERE scope = ? LIMIT 1
    `).get(legacy, legacy, legacy)
    if (existing !== undefined) throw new StorageDeniedError("旧版 conversation scope 存在歧义数据，需要人工迁移。")
    return `conversation-v2:${JSON.stringify([workspaceId, conversationId])}`
  }

  #sumBytes(table: "kv" | "blobs", namespace: string): number {
    const field = table === "kv" ? "value" : "bytes"
    const row = this.#database.prepare(`SELECT COALESCE(SUM(${field === "value" ? "length(CAST(value AS BLOB))" : "bytes"}), 0) AS used FROM ${table} WHERE scope = ?`)
      .get(namespace) as { used: number | bigint }
    return Number(row.used)
  }

  #checkRecordBytes(used: number, current: string | undefined, next: string): void {
    const size = used - Buffer.byteLength(current ?? "", "utf8") + Buffer.byteLength(next, "utf8")
    // 历史数据可能已经超过新限制；允许缩减已有记录，不能继续扩大占用。
    if (size > this.#quotas.maxRecordBytesPerScope && size >= used)
      throw new StorageQuotaError("Records 内容超过当前 scope 的字节配额。")
  }

  #recordCount(namespace: string): number {
    const row = this.#database.prepare("SELECT COUNT(*) AS count FROM records WHERE scope = ?").get(namespace) as { count: number | bigint }
    return Number(row.count)
  }
}

const assertInstallationId = (value: string): void => {
  if (!installationIdPattern.test(value)) throw new StorageDeniedError("无效 installationId。")
}

const assertScopeId = (value: string): void => {
  if (typeof value !== "string" || value.includes("\u0000") || Buffer.from(value, "utf8").toString("utf8") !== value)
    throw new StorageDeniedError("Storage scope ID 无效。")
}

const assertKey = (value: string): void => {
  if (value.length === 0 || value.length > 256 || value.includes("\u0000"))
    throw new StorageDeniedError("Storage key 无效。")
}

const assertBlobId = (value: string): void => {
  if (!/^[0-9a-f-]{36}$/i.test(value)) throw new StorageDeniedError("Blob ID 无效。")
}

const parseValue = (value: string): JsonValue => JSON.parse(value) as JsonValue

const parseRecordConditions = (input: unknown): readonly SubappRecordCondition[] => {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) throw new StorageDeniedError("Records 条件须为 1 至 100 项。")
  for (const item of input) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new StorageDeniedError("Records 条件无效。")
    const { collection, key, exists } = item as Record<string, unknown>
    if (typeof collection !== "string" || typeof key !== "string" || typeof exists !== "boolean") throw new StorageDeniedError("Records 条件无效。")
    const fields = exists ? ["collection", "key", "exists", "value"] : ["collection", "key", "exists"]
    if (Object.keys(item).some(field => !fields.includes(field)) || (exists && !Object.hasOwn(item, "value"))) throw new StorageDeniedError("Records 条件字段无效。")
    assertKey(collection)
    assertKey(key)
  }
  return input as SubappRecordCondition[]
}

const parseRecordMutations = (input: unknown): readonly SubappRecordMutation[] => {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100 || !isServiceJson(input)) throw new StorageDeniedError("Records 批量操作须为 1 至 100 项，总大小不超过 64 KiB 的 JSON。")
  for (const item of input) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new StorageDeniedError("Records 批量操作无效。")
    const { type, collection, key } = item as Record<string, unknown>
    if ((type !== "put" && type !== "delete") || typeof collection !== "string" || typeof key !== "string") throw new StorageDeniedError("Records 批量操作无效。")
    const fields = type === "put" ? ["type", "collection", "key", "value"] : ["type", "collection", "key"]
    if (Object.keys(item).some(field => !fields.includes(field)) || (type === "put" && !Object.hasOwn(item, "value"))) throw new StorageDeniedError("Records 批量操作字段无效。")
    assertKey(collection)
    assertKey(key)
  }
  return input as SubappRecordMutation[]
}

const parseTransactionConditions = (input: unknown, allowKv: boolean): readonly SubappStorageTransactionCondition[] => {
  if (!Array.isArray(input) || input.length > 100) throw new StorageDeniedError("存储事务条件须为 0 至 100 项。")
  for (const item of input as unknown[]) {
    if (allowKv && typeof item === "object" && item !== null && !Array.isArray(item) && (item as Record<string, unknown>)["type"] === "kv") {
      const condition = item as Record<string, unknown>
      const { key, exists } = condition
      if (typeof key !== "string" || typeof exists !== "boolean") throw new StorageDeniedError("KV 事务条件无效。")
      const fields = exists ? ["type", "key", "exists", "value"] : ["type", "key", "exists"]
      if (Object.keys(condition).some(field => !fields.includes(field)) || (exists && !Object.hasOwn(condition, "value"))) throw new StorageDeniedError("KV 事务条件字段无效。")
      assertKey(key)
    } else parseRecordConditions([item])
  }
  return input as SubappStorageTransactionCondition[]
}

const parseCallbackTransaction = (revision: unknown, actions: unknown): { revision: number; actions: readonly SubappStorageTransactionAction[] } => {
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new StorageDeniedError("存储事务版本无效。")
  if (!Array.isArray(actions) || actions.length > 100 || actions.some(item => typeof item !== "object" || item === null || Array.isArray(item) || !["kv.set", "kv.delete", "put", "delete"].includes((item as Record<string, unknown>)["type"] as string))) throw new StorageDeniedError("回调事务仅支持 KV 和记录写入操作。")
  return { revision, actions: actions as SubappStorageTransactionAction[] }
}

const parseTransactionActions = (input: unknown, allowKv: boolean, allowEmpty = false): readonly SubappStorageTransactionAction[] => {
  if (!Array.isArray(input) || (!allowEmpty && input.length === 0) || input.length > 100) throw new StorageDeniedError("Records 事务操作数量无效。")
  for (const item of input as unknown[]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new StorageDeniedError("Records 事务操作无效。")
    const action = item as Record<string, unknown>
    if (allowKv && (action["type"] === "kv.get" || action["type"] === "kv.set" || action["type"] === "kv.delete")) {
      const fields = action["type"] === "kv.set" ? ["type", "key", "value"] : ["type", "key"]
      if (typeof action["key"] !== "string" || Object.keys(action).some(key => !fields.includes(key)) || (action["type"] === "kv.set" && !Object.hasOwn(action, "value"))) throw new StorageDeniedError("KV 事务操作无效。")
      assertKey(action["key"])
      continue
    }
    if (action["type"] === "put" || action["type"] === "delete") { parseRecordMutations([item]); continue }
    const allowed = action["type"] === "get" ? ["type", "collection", "key"] : action["type"] === "query" ? ["type", "collection", "options"] : []
    if (allowed.length === 0 || Object.keys(action).some(key => !allowed.includes(key)) || typeof action["collection"] !== "string") throw new StorageDeniedError("Records 事务读取操作无效。")
    assertKey(action["collection"])
    if (action["type"] === "get") {
      if (typeof action["key"] !== "string") throw new StorageDeniedError("Records 事务记录键无效。")
      assertKey(action["key"])
    } else parseRecordQuery(action["options"])
  }
  return input as SubappStorageTransactionAction[]
}

const parseRecordQuery = (input: unknown): SubappRecordQuery => {
  if (input === undefined) return {}
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).some(key => !["limit", "after", "filters"].includes(key)))
    throw new StorageDeniedError("Records 查询参数无效。")
  const { limit, after, filters } = input as Record<string, unknown>
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)) throw new StorageDeniedError("Records 查询 limit 必须为 1 至 100。")
  if (after !== undefined) {
    if (typeof after !== "string") throw new StorageDeniedError("Records 查询游标无效。")
    assertKey(after)
    if (Buffer.from(after, "utf8").toString("utf8") !== after) throw new StorageDeniedError("Records 查询游标无效。")
  }
  if (filters !== undefined) {
    if (!Array.isArray(filters) || filters.length > 8) throw new StorageDeniedError("Records 查询最多支持 8 个过滤条件。")
    for (const filter of filters) {
      if (typeof filter !== "object" || filter === null || Array.isArray(filter)) throw new StorageDeniedError("Records 查询过滤条件无效。")
      const keys = Object.keys(filter)
      const operators = keys.filter(key => key !== "field")
      if (!Object.hasOwn(filter, "field") || keys.length !== 2 || operators.length !== 1 || !["equals", "gt", "gte", "lt", "lte"].includes(operators[0]!)) throw new StorageDeniedError("Records 查询过滤条件无效。")
      const { field } = filter as Record<string, unknown>
      const operator = operators[0]!
      const operand = (filter as Record<string, unknown>)[operator]
      if (typeof field !== "string") throw new StorageDeniedError("Records 查询字段无效。")
      assertKey(field)
      if (Buffer.from(field, "utf8").toString("utf8") !== field) throw new StorageDeniedError("Records 查询字段无效。")
      if (operator !== "equals" && (typeof operand !== "number" || !Number.isFinite(operand))) throw new StorageDeniedError("Records 查询范围值必须是有限数字。")
      if (operator === "equals" && operand !== null && typeof operand !== "string" && typeof operand !== "boolean" && (typeof operand !== "number" || !Number.isFinite(operand))) throw new StorageDeniedError("Records 查询仅支持标量等值条件。")
      if (typeof operand === "string" && (Buffer.byteLength(operand, "utf8") > 4096 || Buffer.from(operand, "utf8").toString("utf8") !== operand)) throw new StorageDeniedError("Records 查询字符串无效或过长。")
    }
  }
  return input as SubappRecordQuery
}

const matchesRecordFilters = (value: JsonValue, filters: NonNullable<SubappRecordQuery["filters"]>): boolean => {
  if (filters.length === 0) return true
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  return filters.every(filter => {
    if (!Object.hasOwn(value, filter.field)) return false
    const item = value[filter.field]
    if ("equals" in filter) return item === filter.equals
    if (typeof item !== "number") return false
    const range = numericRange(filter)
    if (range.operator === ">") return item > range.value
    if (range.operator === ">=") return item >= range.value
    if (range.operator === "<") return item < range.value
    return item <= range.value
  })
}

const numericRange = (filter: Exclude<SubappRecordFilter, { equals: unknown }>): { operator: ">" | ">=" | "<" | "<="; value: number } => {
  if ("gt" in filter) return { operator: ">", value: filter.gt }
  if ("gte" in filter) return { operator: ">=", value: filter.gte }
  if ("lt" in filter) return { operator: "<", value: filter.lt }
  return { operator: "<=", value: filter.lte }
}
