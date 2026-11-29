import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import type { JsonValue } from "@earendil-works/chord"

export type StorageScope = "installation" | "workspace" | "conversation" | "ephemeral"

export interface StorageContext {
  installationId: string
  workspaceId?: string
  conversationId?: string
}

export interface StorageBrokerQuotas {
  maxKvBytesPerScope: number
  maxRecordsPerScope: number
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
  readonly #ephemeralKv = new Map<string, Map<string, JsonValue>>()
  readonly #ephemeralRecords = new Map<string, Map<string, Map<string, JsonValue>>>()
  readonly #ephemeralBlobs = new Map<string, Map<string, Uint8Array>>()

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

  static async deleteInstallationData(dataRoot: string, installationId: string): Promise<void> {
    assertInstallationId(installationId)
    const dataDirectory = path.join(path.resolve(dataRoot), "installations", installationId, "data")
    await rm(dataDirectory, { recursive: true, force: true })
  }

  getKv(context: StorageContext, scope: StorageScope, key: string): JsonValue | undefined {
    const namespace = this.#namespace(context, scope)
    assertKey(key)
    if (scope === "ephemeral") return this.#ephemeralKv.get(namespace)?.get(key)
    const row = this.#database.prepare("SELECT value FROM kv WHERE scope = ? AND key = ?").get(namespace, key) as { value: string } | undefined
    return row === undefined ? undefined : parseValue(row.value)
  }

  setKv(context: StorageContext, scope: StorageScope, key: string, value: JsonValue): void {
    const namespace = this.#namespace(context, scope)
    assertKey(key)
    if (scope === "ephemeral") {
      const values = this.#ephemeralKv.get(namespace) ?? new Map<string, JsonValue>()
      values.set(key, value)
      this.#ephemeralKv.set(namespace, values)
      return
    }
    const encoded = JSON.stringify(value)
    const current = this.#database.prepare("SELECT value FROM kv WHERE scope = ? AND key = ?").get(namespace, key) as { value: string } | undefined
    const used = this.#sumBytes("kv", namespace)
    const next = used - Buffer.byteLength(current?.value ?? "", "utf8") + Buffer.byteLength(encoded, "utf8")
    if (next > this.#quotas.maxKvBytesPerScope)
      throw new StorageQuotaError("KV 写入超过当前 scope 的配额。")
    this.#database.prepare("INSERT OR REPLACE INTO kv (scope, key, value) VALUES (?, ?, ?)").run(namespace, key, encoded)
  }

  putRecord(context: StorageContext, scope: StorageScope, collection: string, key: string, value: JsonValue): void {
    const namespace = this.#namespace(context, scope)
    assertKey(collection)
    assertKey(key)
    if (scope === "ephemeral") {
      const collections = this.#ephemeralRecords.get(namespace) ?? new Map<string, Map<string, JsonValue>>()
      const records = collections.get(collection) ?? new Map<string, JsonValue>()
      records.set(key, value)
      collections.set(collection, records)
      this.#ephemeralRecords.set(namespace, collections)
      return
    }
    const exists = this.#database.prepare("SELECT 1 AS found FROM records WHERE scope = ? AND collection = ? AND key = ?").get(namespace, collection, key) !== undefined
    if (!exists && this.#recordCount(namespace) >= this.#quotas.maxRecordsPerScope)
      throw new StorageQuotaError("Records 数量超过当前 scope 的配额。")
    this.#database.prepare("INSERT OR REPLACE INTO records (scope, collection, key, value) VALUES (?, ?, ?, ?)")
      .run(namespace, collection, key, JSON.stringify(value))
  }

  listRecords(context: StorageContext, scope: StorageScope, collection: string): ReadonlyArray<{ key: string; value: JsonValue }> {
    const namespace = this.#namespace(context, scope)
    assertKey(collection)
    if (scope === "ephemeral") {
      return [...(this.#ephemeralRecords.get(namespace)?.get(collection) ?? new Map())]
        .map(([key, value]) => ({ key, value }))
    }
    const rows = this.#database.prepare("SELECT key, value FROM records WHERE scope = ? AND collection = ? ORDER BY key")
      .all(namespace, collection) as unknown as ReadonlyArray<{ key: string; value: string }>
    return rows.map(row => ({ key: row.key, value: parseValue(row.value) }))
  }

  async putBlob(context: StorageContext, scope: StorageScope, bytes: Uint8Array): Promise<{ id: string; bytes: number }> {
    const namespace = this.#namespace(context, scope)
    if (bytes.byteLength === 0) throw new StorageDeniedError("不允许写入空 Blob。")
    if (scope === "ephemeral") {
      const id = randomUUID()
      const blobs = this.#ephemeralBlobs.get(namespace) ?? new Map<string, Uint8Array>()
      blobs.set(id, bytes.slice())
      this.#ephemeralBlobs.set(namespace, blobs)
      return { id, bytes: bytes.byteLength }
    }
    if (this.#sumBytes("blobs", namespace) + bytes.byteLength > this.#quotas.maxBlobBytesPerScope)
      throw new StorageQuotaError("Blob 写入超过当前 scope 的配额。")
    const id = randomUUID()
    await writeFile(path.join(this.#blobDirectory, id), bytes)
    this.#database.prepare("INSERT INTO blobs (scope, id, bytes) VALUES (?, ?, ?)").run(namespace, id, bytes.byteLength)
    return { id, bytes: bytes.byteLength }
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
    if (context.installationId !== this.#installationId)
      throw new StorageDeniedError("Storage context 不属于当前 installation。")
    switch (scope) {
      case "installation":
        return "installation"
      case "workspace":
        if (context.workspaceId === undefined || context.workspaceId === "")
          throw new StorageDeniedError("workspace scope 需要可信 workspaceId。")
        return `workspace:${context.workspaceId}`
      case "conversation":
        if (context.workspaceId === undefined || context.conversationId === undefined || context.workspaceId === "" || context.conversationId === "")
          throw new StorageDeniedError("conversation scope 需要可信 workspaceId 与 conversationId。")
        return `conversation:${context.workspaceId}:${context.conversationId}`
      case "ephemeral":
        return `ephemeral:${context.workspaceId ?? "-"}:${context.conversationId ?? "-"}`
    }
  }

  #sumBytes(table: "kv" | "blobs", namespace: string): number {
    const field = table === "kv" ? "value" : "bytes"
    const row = this.#database.prepare(`SELECT COALESCE(SUM(${field === "value" ? "length(value)" : "bytes"}), 0) AS used FROM ${table} WHERE scope = ?`)
      .get(namespace) as { used: number | bigint }
    return Number(row.used)
  }

  #recordCount(namespace: string): number {
    const row = this.#database.prepare("SELECT COUNT(*) AS count FROM records WHERE scope = ?").get(namespace) as { count: number | bigint }
    return Number(row.count)
  }
}

const assertInstallationId = (value: string): void => {
  if (!installationIdPattern.test(value)) throw new StorageDeniedError("无效 installationId。")
}

const assertKey = (value: string): void => {
  if (value.length === 0 || value.length > 256 || value.includes("\u0000"))
    throw new StorageDeniedError("Storage key 无效。")
}

const assertBlobId = (value: string): void => {
  if (!/^[0-9a-f-]{36}$/i.test(value)) throw new StorageDeniedError("Blob ID 无效。")
}

const parseValue = (value: string): JsonValue => JSON.parse(value) as JsonValue
