import { mkdirSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import type { SubappJobResource } from "./job-resource-governor.ts"

type Usage = Record<SubappJobResource, number>
type Row = { day: number; aiTokens: number; networkBytes: number; blobBytes: number }
type JobRow = Usage & { installationId: string }
type JobKey = { jobId: string; occurrenceId: string; installationId: string }
const emptyUsage = (): Usage => ({ aiTokens: 0, networkBytes: 0, blobBytes: 0 })

/** 每个 installation 只保留当前 UTC 日的账本；同一宿主的多个调用共享 SQLite 提交点。 */
export class SubappResourceLedger {
  readonly #db: DatabaseSync
  #failed = false

  constructor(dataRoot: string) {
    const directory = path.join(path.resolve(dataRoot), "subapps")
    mkdirSync(directory, { recursive: true })
    this.#db = new DatabaseSync(path.join(directory, "resource-usage.sqlite"))
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS usage (
        installationId TEXT PRIMARY KEY,
        day INTEGER NOT NULL,
        aiTokens INTEGER NOT NULL,
        networkBytes INTEGER NOT NULL,
        blobBytes INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS job_usage (
        jobId TEXT NOT NULL,
        occurrenceId TEXT NOT NULL,
        installationId TEXT NOT NULL,
        aiTokens INTEGER NOT NULL,
        networkBytes INTEGER NOT NULL,
        blobBytes INTEGER NOT NULL,
        PRIMARY KEY (jobId, occurrenceId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS job_usage_installation ON job_usage (installationId);
    `)
  }

  /** 在事务内读取、判断并写入，避免并发宿主覆盖相同 installation 的用量。 */
  charge(input: { installationId: string; jobId?: string; occurrenceId?: string; resource: SubappJobResource; amount: number }, check: (installation: number, job: number) => void): { installation: number; job: number } {
    this.#assertUsable()
    this.#db.exec("BEGIN IMMEDIATE")
    try {
      const { day, usage } = this.#current(input.installationId)
      const occurrenceId = input.occurrenceId ?? input.jobId
      const row = input.jobId === undefined ? undefined : this.#job(input.jobId, occurrenceId!)
      if (row !== undefined && row.installationId !== input.installationId) throw new Error("Subapp Job 资源账本所属实例不匹配。")
      const jobUsage = row === undefined ? emptyUsage() : { aiTokens: row.aiTokens, networkBytes: row.networkBytes, blobBytes: row.blobBytes }
      const current = { installation: usage[input.resource], job: jobUsage[input.resource] }
      check(current.installation, current.job)
      const next = current.installation + input.amount
      const nextJob = current.job + input.amount
      if (!Number.isSafeInteger(next) || !Number.isSafeInteger(nextJob)) throw new Error("Subapp 资源用量超出可记录范围。")
      if (input.amount > 0) {
        usage[input.resource] = next
        this.#db.prepare(`INSERT INTO usage (installationId, day, aiTokens, networkBytes, blobBytes) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(installationId) DO UPDATE SET day = excluded.day, aiTokens = excluded.aiTokens, networkBytes = excluded.networkBytes, blobBytes = excluded.blobBytes`)
          .run(input.installationId, day, usage.aiTokens, usage.networkBytes, usage.blobBytes)
        if (input.jobId !== undefined) {
          jobUsage[input.resource] = nextJob
          this.#db.prepare(`INSERT INTO job_usage (jobId, occurrenceId, installationId, aiTokens, networkBytes, blobBytes) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(jobId, occurrenceId) DO UPDATE SET aiTokens = excluded.aiTokens, networkBytes = excluded.networkBytes, blobBytes = excluded.blobBytes`)
            .run(input.jobId, occurrenceId!, input.installationId, jobUsage.aiTokens, jobUsage.networkBytes, jobUsage.blobBytes)
        }
      }
      this.#db.exec("COMMIT")
      return current
    } catch (error) {
      try { this.#db.exec("ROLLBACK") }
      catch (rollbackError) { this.#failed = true; throw new AggregateError([error, rollbackError], "资源账本回滚失败，提交状态需要检查。") }
      throw error
    }
  }

  usage(installationId: string): Usage { return this.#current(installationId).usage }
  jobUsage(jobId: string, occurrenceId: string): JobRow | undefined { this.#assertUsable(); return this.#job(jobId, occurrenceId) }
  jobKeys(after?: Pick<JobKey, "jobId" | "occurrenceId">): readonly JobKey[] {
    this.#assertUsable()
    return this.#db.prepare(`SELECT jobId, occurrenceId, installationId FROM job_usage
      WHERE (? IS NULL OR jobId > ? OR (jobId = ? AND occurrenceId > ?))
      ORDER BY jobId, occurrenceId LIMIT 256`)
      .all(after?.jobId ?? null, after?.jobId ?? null, after?.jobId ?? null, after?.occurrenceId ?? null) as unknown as JobKey[]
  }
  releaseJob(jobId: string, occurrenceId?: string): void {
    this.#assertUsable()
    if (occurrenceId === undefined) this.#db.prepare("DELETE FROM job_usage WHERE jobId = ?").run(jobId)
    else this.#db.prepare("DELETE FROM job_usage WHERE jobId = ? AND occurrenceId = ?").run(jobId, occurrenceId)
  }
  removeInstallation(installationId: string): void {
    this.#assertUsable()
    this.#db.exec("BEGIN IMMEDIATE")
    try {
      this.#db.prepare("DELETE FROM job_usage WHERE installationId = ?").run(installationId)
      this.#db.prepare("DELETE FROM usage WHERE installationId = ?").run(installationId)
      this.#db.exec("COMMIT")
    } catch (error) {
      try { this.#db.exec("ROLLBACK") }
      catch (rollbackError) { this.#failed = true; throw new AggregateError([error, rollbackError], "资源账本回滚失败，提交状态需要检查。") }
      throw error
    }
  }
  close(): void { this.#db.close() }

  #current(installationId: string): { day: number; usage: Usage } {
    this.#assertUsable()
    const today = Math.floor(Date.now() / 86_400_000)
    const row = this.#db.prepare("SELECT day, aiTokens, networkBytes, blobBytes FROM usage WHERE installationId = ?").get(installationId) as Row | undefined
    if (row !== undefined && [row.day, row.aiTokens, row.networkBytes, row.blobBytes].some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error("Subapp 资源账本数据无效。")
    if (row === undefined || row.day < today) return { day: today, usage: emptyUsage() }
    // 时钟回拨不能重置已经记账的配额；直到时钟再次跨过已记录的日期才开启新窗口。
    return { day: row.day, usage: { aiTokens: row.aiTokens, networkBytes: row.networkBytes, blobBytes: row.blobBytes } }
  }

  #job(jobId: string, occurrenceId: string): JobRow | undefined {
    const row = this.#db.prepare("SELECT installationId, aiTokens, networkBytes, blobBytes FROM job_usage WHERE jobId = ? AND occurrenceId = ?").get(jobId, occurrenceId) as JobRow | undefined
    if (row !== undefined && [row.aiTokens, row.networkBytes, row.blobBytes].some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error("Subapp Job 资源账本数据无效。")
    return row
  }

  #assertUsable(): void { if (this.#failed) throw new Error("Subapp 资源账本已失效，请重新启动宿主。") }
}
