import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappJob, SubappJobTrigger } from "@pi/shared-types"

const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const maxInputBytes = 64 * 1024

export interface SubappJobExecutor {
  execute(job: SubappJob, signal: AbortSignal, reportProgress: (progress: NonNullable<SubappJob["progress"]>) => Promise<void>): Promise<void>
}

/** 持久化、installation 隔离的后台任务队列。执行器永远是 Host proxy，不执行 package callback。 */
export class SubappJobScheduler {
  readonly #root: string
  readonly #auditFile: string
  readonly #executor: SubappJobExecutor
  readonly #running = new Map<string, AbortController>()
  readonly #cancelled = new Set<string>()
  readonly #concurrency: number
  readonly #perInstallationConcurrency: number
  readonly #maxQueuedPerInstallation: number
  readonly #maxRuntimeMs: number
  readonly #maxAttempts: number
  readonly #runningByInstallation = new Map<string, number>()
  readonly #onEvent?: (event: { jobId: string; installationId: string; state: SubappJob["state"] }) => void

  constructor(input: { dataRoot: string; executor: SubappJobExecutor; concurrency?: number; perInstallationConcurrency?: number; maxQueuedPerInstallation?: number; maxRuntimeMs?: number; maxAttempts?: number; onEvent?: (event: { jobId: string; installationId: string; state: SubappJob["state"] }) => void }) {
    this.#root = path.join(path.resolve(input.dataRoot), "subapps", "jobs")
    this.#auditFile = path.join(path.resolve(input.dataRoot), "subapps", "audit", "jobs.jsonl")
    this.#executor = input.executor
    this.#concurrency = input.concurrency ?? 2
    this.#perInstallationConcurrency = input.perInstallationConcurrency ?? 1
    this.#maxQueuedPerInstallation = input.maxQueuedPerInstallation ?? 32
    this.#maxRuntimeMs = input.maxRuntimeMs ?? 5 * 60_000
    this.#maxAttempts = input.maxAttempts ?? 2
    this.#onEvent = input.onEvent
  }

  async enqueue(input: { installationId: string; trigger: SubappJobTrigger; input?: Record<string, unknown> }): Promise<SubappJob> {
    if (!installationIdPattern.test(input.installationId)) throw new Error("Subapp Job installationId 无效。")
    const payload = input.input ?? {}
    const queued = await this.#queued()
    if (queued.filter(job => job.installationId === input.installationId).length >= this.#maxQueuedPerInstallation) throw new Error("Subapp installation Job 队列已达到上限。")
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > maxInputBytes) throw new Error("Subapp Job 输入超过 64 KiB。")
    const now = Date.now()
    const job: SubappJob = { jobId: randomUUID(), installationId: input.installationId, trigger: input.trigger, state: "queued", createdAt: now, updatedAt: now, input: payload, attempt: 0 }
    await this.#write(job)
    void this.drain()
    return job
  }

  async get(jobId: string): Promise<SubappJob | undefined> { return await readFile(this.#file(jobId), "utf8").then(value => JSON.parse(value) as SubappJob).catch(error => (isMissing(error) ? undefined : Promise.reject(error))) }

  /** 运营面板仅取 metadata；绝不把 Job input 或 progress message 返回给 Renderer。 */
  async list(input: { installationId?: string; limit?: number } = {}): Promise<readonly SubappJob[]> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(this.#root, { withFileTypes: true })).catch(error => (isMissing(error) ? [] : Promise.reject(error)))
    const jobs = await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith(".json")).map(async entry => await this.get(entry.name.slice(0, -5))))
    return jobs.filter((job): job is SubappJob => job !== undefined && (input.installationId === undefined || job.installationId === input.installationId)).sort((left, right) => right.updatedAt - left.updatedAt).slice(0, limit)
  }

  async reportProgress(jobId: string, progress: NonNullable<SubappJob["progress"]>): Promise<void> {
    if (!Number.isFinite(progress.current) || progress.current < 0 || (progress.total !== undefined && (!Number.isFinite(progress.total) || progress.total < progress.current)) || (progress.message !== undefined && progress.message.length > 500)) throw new Error("Subapp Job progress 无效。")
    const job = await this.get(jobId)
    if (job?.state !== "running") throw new Error("仅运行中的 Subapp Job 可更新 progress。")
    await this.#write({ ...job, progress, updatedAt: Date.now() })
  }

  async cancel(jobId: string): Promise<void> {
    this.#cancelled.add(jobId)
    const active = this.#running.get(jobId)
    if (active !== undefined) active.abort()
    const job = await this.get(jobId)
    if (job === undefined || job.state === "succeeded" || job.state === "failed" || job.state === "cancelled") return
    await this.#write({ ...job, state: "cancelled", updatedAt: Date.now() })
  }

  /** 重启恢复：原来 running 的任务收敛为 queued；Host 决定何时 drain。 */
  async recover(): Promise<void> {
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(this.#root, { withFileTypes: true })).catch(error => (isMissing(error) ? [] : Promise.reject(error)))
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue
      const job = await this.get(entry.name.slice(0, -5))
      if (job?.state === "running") await this.#write({ ...job, state: "queued", updatedAt: Date.now() })
    }
    void this.drain()
  }

  async drain(): Promise<void> {
    if (this.#running.size >= this.#concurrency) return
    const queued = await this.#queued()
    for (const job of queued) {
      if (this.#running.size >= this.#concurrency) break
      if ((this.#runningByInstallation.get(job.installationId) ?? 0) >= this.#perInstallationConcurrency) continue
      void this.#run(job)
    }
  }

  async #run(job: SubappJob): Promise<void> {
    const controller = new AbortController()
    this.#running.set(job.jobId, controller)
    this.#runningByInstallation.set(job.installationId, (this.#runningByInstallation.get(job.installationId) ?? 0) + 1)
    const latest = await this.get(job.jobId)
    if (latest?.state !== "queued" || controller.signal.aborted || this.#cancelled.has(job.jobId)) {
      this.#cancelled.delete(job.jobId)
      this.#running.delete(job.jobId)
      const remaining = (this.#runningByInstallation.get(job.installationId) ?? 1) - 1
      if (remaining <= 0) this.#runningByInstallation.delete(job.installationId); else this.#runningByInstallation.set(job.installationId, remaining)
      return
    }
    await this.#write({ ...job, state: "running", updatedAt: Date.now() })
    if (controller.signal.aborted) {
      await this.#write({ ...job, state: "cancelled", updatedAt: Date.now() })
      this.#running.delete(job.jobId)
      const remaining = (this.#runningByInstallation.get(job.installationId) ?? 1) - 1
      if (remaining <= 0) this.#runningByInstallation.delete(job.installationId); else this.#runningByInstallation.set(job.installationId, remaining)
      return
    }
    let timedOut = false
    const timeout = setTimeout(() => { timedOut = true; controller.abort() }, this.#maxRuntimeMs)
    try {
      await this.#executor.execute(job, controller.signal, async progress => await this.reportProgress(job.jobId, progress))
      const current = await this.get(job.jobId)
      if (current?.state === "running") await this.#write({ ...current, state: "succeeded", updatedAt: Date.now() })
    } catch (error) {
      const current = await this.get(job.jobId)
      if (current?.state === "running") {
        if (!controller.signal.aborted && current.attempt + 1 < this.#maxAttempts) await this.#write({ ...current, state: "queued", attempt: current.attempt + 1, updatedAt: Date.now(), error: { code: "job_retry", message: "Subapp Job 将由 Host Scheduler 重试。" } })
        else await this.#write({ ...current, state: controller.signal.aborted && !timedOut ? "cancelled" : "failed", updatedAt: Date.now(), error: controller.signal.aborted && !timedOut ? undefined : { code: timedOut ? "job_timeout" : "job_failed", message: timedOut ? "Subapp Job 超过运行时长上限。" : error instanceof Error ? error.message : String(error) } })
      }
    } finally {
      clearTimeout(timeout)
      this.#running.delete(job.jobId)
      const remaining = (this.#runningByInstallation.get(job.installationId) ?? 1) - 1
      if (remaining <= 0) this.#runningByInstallation.delete(job.installationId)
      else this.#runningByInstallation.set(job.installationId, remaining)
      void this.drain()
    }
  }

  async #queued(): Promise<SubappJob[]> {
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(this.#root, { withFileTypes: true })).catch(error => (isMissing(error) ? [] : Promise.reject(error)))
    const jobs = await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith(".json")).map(async entry => await this.get(entry.name.slice(0, -5))))
    return jobs.filter((job): job is SubappJob => job?.state === "queued").sort((a, b) => a.createdAt - b.createdAt)
  }

  async #write(job: SubappJob): Promise<void> {
    const target = this.#file(job.jobId)
    await mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(job)}\n`, "utf8")
    await rename(temporary, target)
    const event = { jobId: job.jobId, installationId: job.installationId, state: job.state }
    this.#onEvent?.(event)
    await mkdir(path.dirname(this.#auditFile), { recursive: true })
    await appendFile(this.#auditFile, `${JSON.stringify({ at: Date.now(), ...event })}\n`, "utf8")
  }

  #file(jobId: string): string { return path.join(this.#root, `${jobId}.json`) }
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
