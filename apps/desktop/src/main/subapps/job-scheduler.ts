import { createHash, randomUUID } from "node:crypto"
import { appendFile, mkdir, opendir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

import type { SubappJob, SubappJobTrigger } from "@pi/shared-types"

const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const maxInputBytes = 64 * 1024
const maxWakeDelayMs = 60_000
const minRecurrenceMs = 60_000
const maxRecurrenceMs = 30 * 24 * 60 * 60 * 1_000

export interface SubappJobExecutor {
  /** Electron 执行器会先销毁旧 Service 并等待在途操作，再结束被取消的任务。 */
  readonly settlesCancellation?: boolean
  execute(job: SubappJob, signal: AbortSignal, reportProgress: (progress: NonNullable<SubappJob["progress"]>) => Promise<void>): Promise<void>
}

/** 持久化、installation 隔离的后台任务队列。执行器永远是 Host proxy，不执行 package callback。 */
export class SubappJobScheduler {
  readonly #root: string
  readonly #auditFile: string
  readonly #executor: SubappJobExecutor
  readonly #running = new Map<string, AbortController>()
  readonly #runningTasks = new Map<string, Promise<void>>()
  readonly #runningInstallations = new Map<string, string>()
  readonly #mutations = new Map<string, Promise<void>>()
  readonly #enqueues = new Map<string, Promise<void>>()
  readonly #removedInstallations = new Set<string>()
  readonly #suspendedInstallations = new Set<string>()
  readonly #cancelled = new Set<string>()
  readonly #concurrency: number
  readonly #perInstallationConcurrency: number
  readonly #maxQueuedPerInstallation: number
  readonly #maxStoredSubappJobsPerInstallation: number
  readonly #maxRuntimeMs: number
  readonly #maxAttempts: number
  readonly #runningByInstallation = new Map<string, number>()
  readonly #onEvent?: (event: { jobId: string; occurrenceId: string; installationId: string; state: SubappJob["state"] }) => void
  readonly #onOccurrenceFinished?: (event: { jobId: string; occurrenceId: string; installationId: string }) => void
  readonly #canExecute?: (installationId: string, job: SubappJob) => Promise<boolean>
  readonly #canDelete?: (job: SubappJob) => Promise<boolean>
  #draining = false
  #drainAgain = false
  #shuttingDown = false
  #wakeTimer: ReturnType<typeof setTimeout> | undefined

  constructor(input: { dataRoot: string; executor: SubappJobExecutor; concurrency?: number; perInstallationConcurrency?: number; maxQueuedPerInstallation?: number; maxStoredSubappJobsPerInstallation?: number; maxRuntimeMs?: number; maxAttempts?: number; canExecute?: (installationId: string, job: SubappJob) => Promise<boolean>; canDelete?: (job: SubappJob) => Promise<boolean>; onEvent?: (event: { jobId: string; occurrenceId: string; installationId: string; state: SubappJob["state"] }) => void; onOccurrenceFinished?: (event: { jobId: string; occurrenceId: string; installationId: string }) => void }) {
    this.#root = path.join(path.resolve(input.dataRoot), "subapps", "jobs")
    this.#auditFile = path.join(path.resolve(input.dataRoot), "subapps", "audit", "jobs.jsonl")
    this.#executor = input.executor
    this.#concurrency = input.concurrency ?? 2
    this.#perInstallationConcurrency = input.perInstallationConcurrency ?? 1
    this.#maxQueuedPerInstallation = input.maxQueuedPerInstallation ?? 32
    this.#maxStoredSubappJobsPerInstallation = input.maxStoredSubappJobsPerInstallation ?? 1_000
    this.#maxRuntimeMs = input.maxRuntimeMs ?? 5 * 60_000
    this.#maxAttempts = input.maxAttempts ?? 2
    this.#onEvent = input.onEvent
    this.#onOccurrenceFinished = input.onOccurrenceFinished
    this.#canExecute = input.canExecute
    this.#canDelete = input.canDelete
  }

  async enqueue(input: { installationId: string; trigger: SubappJobTrigger; input?: Record<string, unknown>; origin?: "subapp"; scheduledAt?: number; repeatEveryMs?: number; idempotencyKey?: string; idempotencyNamespace?: "event" | "outbox"; jobId?: string; onAccepted?: (job: SubappJob) => void }): Promise<SubappJob> {
    if (!installationIdPattern.test(input.installationId)) throw new Error("Subapp Job installationId 无效。")
    if (input.scheduledAt !== undefined && (input.trigger !== "schedule" || !Number.isSafeInteger(input.scheduledAt) || input.scheduledAt < 0)) throw new Error("Subapp Job 计划时间无效。")
    if (input.repeatEveryMs !== undefined && (input.origin !== "subapp" || input.trigger !== "schedule" || input.scheduledAt === undefined || !Number.isSafeInteger(input.repeatEveryMs) || input.repeatEveryMs < minRecurrenceMs || input.repeatEveryMs > maxRecurrenceMs)) throw new Error("Subapp Job 周期间隔必须为 1 分钟至 30 天的整数毫秒。")
    if (input.idempotencyKey !== undefined && (input.origin !== "subapp" || typeof input.idempotencyKey !== "string" || input.idempotencyKey.length === 0 || Buffer.byteLength(input.idempotencyKey, "utf8") > 128)) throw new Error("Subapp Job 幂等键必须是 1–128 字节的字符串。")
    if (input.idempotencyNamespace !== undefined && (input.trigger !== "event" || input.idempotencyKey === undefined)) throw new Error("Subapp Job 幂等键命名空间无效。")
    if ((input.jobId !== undefined || input.onAccepted !== undefined) && (input.idempotencyNamespace !== "outbox" || input.jobId === undefined || !jobIdPattern.test(input.jobId))) throw new Error("Subapp 事务事件 Job ID 无效。")
    const idempotencyKeyHash = input.idempotencyKey === undefined ? undefined : createHash("sha256").update(input.idempotencyNamespace === undefined ? input.idempotencyKey : `${input.idempotencyNamespace}:${input.idempotencyKey}`, "utf8").digest("hex")
    // 同一 installation 的数量检查和写入必须串行，否则并发提交会同时越过配额。
    const previous = this.#enqueues.get(input.installationId) ?? Promise.resolve()
    const operation = previous.then(async () => {
      if (this.#shuttingDown) throw new Error("Subapp Host 正在关闭，无法创建 Job。")
      if (this.#removedInstallations.has(input.installationId)) throw new Error("Subapp 正在卸载，无法创建 Job。")
      if (this.#suspendedInstallations.has(input.installationId)) throw new Error("Subapp 已暂停，无法创建 Job。")
      const payload = input.input ?? {}
      const serialized = JSON.stringify(payload)
      if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > maxInputBytes) throw new Error("Subapp Job 输入超过 64 KiB。")
      const normalizedPayload = JSON.parse(serialized) as Record<string, unknown>
      let queued = 0
      let stored = 0
      for await (const job of this.#jobs()) {
        if (input.jobId === job.jobId && (job.installationId !== input.installationId || job.idempotencyNamespace !== "outbox" || job.idempotencyKeyHash !== idempotencyKeyHash)) throw new Error("Subapp 事务事件 Job ID 已被占用。")
        if (job.installationId !== input.installationId) continue
        if (idempotencyKeyHash !== undefined && job.origin === "subapp" && job.idempotencyNamespace === input.idempotencyNamespace && job.idempotencyKeyHash === idempotencyKeyHash) {
          if (this.#shuttingDown || this.#removedInstallations.has(input.installationId) || this.#suspendedInstallations.has(input.installationId)) throw new Error("Subapp 已停止接受新 Job。")
          if (job.trigger !== input.trigger || (job.recurrence?.firstAt ?? job.scheduledAt) !== input.scheduledAt || job.recurrence?.everyMs !== input.repeatEveryMs || !isDeepStrictEqual(job.input, normalizedPayload)) throw new Error("Subapp Job 幂等键已用于不同的任务请求。")
          if (input.jobId !== undefined && input.jobId !== job.jobId) throw new Error("Subapp 事务事件 Job ID 不一致。")
          input.onAccepted?.(job)
          if (input.idempotencyNamespace === "outbox") void this.drain().catch(error => console.error("[subapp] Job 调度失败", error))
          return job
        }
        // 周期任务运行结束后会重新排队，运行期间仍需预留队列名额。
        if (job.state === "queued" || (job.state === "running" && job.recurrence !== undefined)) queued += 1
        if (job.origin === "subapp") stored += 1
      }
      if (this.#shuttingDown || this.#removedInstallations.has(input.installationId) || this.#suspendedInstallations.has(input.installationId)) throw new Error("Subapp 已停止接受新 Job。")
      if (input.origin === "subapp" && input.trigger === "schedule" && (input.scheduledAt === undefined || input.scheduledAt <= Date.now() || input.scheduledAt > Date.now() + 365 * 24 * 60 * 60 * 1_000)) throw new Error("Job 计划时间必须在未来一年内，以 Unix 毫秒表示。")
      if (queued >= this.#maxQueuedPerInstallation) throw new Error("Subapp installation Job 队列已达到上限。")
      if (input.origin === "subapp" && stored >= this.#maxStoredSubappJobsPerInstallation) throw new Error("Subapp Job 历史记录已达到上限，请删除已结束的任务。")
      const now = Date.now()
      const job: SubappJob = { jobId: input.jobId ?? randomUUID(), installationId: input.installationId, trigger: input.trigger, state: "queued", createdAt: now, updatedAt: now, input: normalizedPayload, attempt: 0, ...(input.origin === undefined ? {} : { origin: input.origin }), ...(input.scheduledAt === undefined ? {} : { scheduledAt: input.scheduledAt }), ...(input.repeatEveryMs === undefined || input.scheduledAt === undefined ? {} : { recurrence: { everyMs: input.repeatEveryMs, firstAt: input.scheduledAt } }), ...(idempotencyKeyHash === undefined ? {} : { idempotencyKeyHash }), ...(input.idempotencyNamespace === undefined ? {} : { idempotencyNamespace: input.idempotencyNamespace }) }
      await this.#write(job)
      input.onAccepted?.(job)
      void this.drain().catch(error => console.error("[subapp] Job 调度失败", error))
      return job
    })
    const settled = operation.then(() => {}, () => {})
    this.#enqueues.set(input.installationId, settled)
    try { return await operation }
    finally { if (this.#enqueues.get(input.installationId) === settled) this.#enqueues.delete(input.installationId) }
  }

  async get(jobId: string): Promise<SubappJob | undefined> { return await readFile(this.#file(jobId), "utf8").then(value => JSON.parse(value) as SubappJob).catch(error => (isMissing(error) ? undefined : Promise.reject(error))) }

  /** 调用方负责限制返回字段；运营面板不得返回 input 或 progress message。 */
  async list(input: { installationId?: string; limit?: number; origin?: "subapp"; activeFirst?: boolean } = {}): Promise<readonly SubappJob[]> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
    const jobs: SubappJob[] = []
    const compare = (left: SubappJob, right: SubappJob): number => (input.activeFirst ? Number(isActive(right)) - Number(isActive(left)) : 0) || right.updatedAt - left.updatedAt || left.jobId.localeCompare(right.jobId)
    for await (const job of this.#jobs()) {
      if ((input.installationId !== undefined && job.installationId !== input.installationId) || (input.origin !== undefined && job.origin !== input.origin)) continue
      let low = 0
      let high = jobs.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (compare(job, jobs[mid]!) < 0) high = mid
        else low = mid + 1
      }
      if (low < limit) { jobs.splice(low, 0, job); if (jobs.length > limit) jobs.pop() }
    }
    return jobs
  }

  /** 仅删除本实例由应用提交的终态记录；与状态更新共享同一个串行队列。 */
  async deleteCompleted(input: { jobId: string; installationId: string }): Promise<void> {
    if (!installationIdPattern.test(input.installationId)) throw new Error("Subapp Job installationId 无效。")
    // 与提交串行，避免去重刚返回已有 ID 就被并发清理删除。
    const previousEnqueue = this.#enqueues.get(input.installationId) ?? Promise.resolve()
    const operation = previousEnqueue.then(async () => {
      const previous = this.#mutations.get(input.jobId) ?? Promise.resolve()
      const deletion = previous.then(async () => {
        const job = await this.get(input.jobId)
        if (job === undefined || job.installationId !== input.installationId || job.origin !== "subapp") throw new Error("Subapp Job 不存在。")
        if (job.state !== "succeeded" && job.state !== "failed" && job.state !== "cancelled") throw new Error("只能删除已结束的 Subapp Job。")
        if (this.#canDelete !== undefined && !await this.#canDelete(job)) throw new Error("事务事件尚未确认投递，暂时不能删除任务。")
        await rm(this.#file(input.jobId))
        try {
          await mkdir(path.dirname(this.#auditFile), { recursive: true })
          await appendFile(this.#auditFile, `${JSON.stringify({ at: Date.now(), jobId: job.jobId, installationId: job.installationId, action: "delete" })}\n`, "utf8")
        } catch (error) { console.error("[subapp] Job 删除审计记录写入失败", error) }
      })
      const settled = deletion.then(() => {}, () => {})
      this.#mutations.set(input.jobId, settled)
      try { await deletion } finally { if (this.#mutations.get(input.jobId) === settled) this.#mutations.delete(input.jobId) }
    })
    const settled = operation.then(() => {}, () => {})
    this.#enqueues.set(input.installationId, settled)
    try { await operation } finally { if (this.#enqueues.get(input.installationId) === settled) this.#enqueues.delete(input.installationId) }
  }

  async reportProgress(jobId: string, progress: NonNullable<SubappJob["progress"]>): Promise<void> {
    if (!Number.isFinite(progress.current) || progress.current < 0 || (progress.total !== undefined && (!Number.isFinite(progress.total) || progress.total < progress.current)) || (progress.message !== undefined && (typeof progress.message !== "string" || progress.message.length > 500))) throw new Error("Subapp Job progress 无效。")
    await this.#mutate(jobId, job => {
      if (job?.state !== "running" || this.#running.get(jobId)?.signal.aborted || this.#cancelled.has(jobId)) throw new Error("仅运行中的 Subapp Job 可更新 progress。")
      return { ...job, progress, updatedAt: Date.now() }
    })
  }

  async cancel(jobId: string): Promise<void> {
    this.#cancelled.add(jobId)
    const active = this.#running.get(jobId)
    if (active !== undefined) active.abort()
    try {
      if (active !== undefined && this.#executor.settlesCancellation === true) await this.#runningTasks.get(jobId)
      await this.#mutate(jobId, job => job === undefined || job.state === "succeeded" || job.state === "failed" || job.state === "cancelled" ? undefined : { ...job, state: "cancelled", updatedAt: Date.now() })
    } finally {
      this.#cancelled.delete(jobId)
      void this.drain().catch(error => console.error("[subapp] Job 调度失败", error))
    }
  }

  /** 阻止新任务，取消并等待运行中的任务，然后删除该安装实例的任务记录。 */
  async removeInstallation(installationId: string): Promise<void> {
    if (!installationIdPattern.test(installationId)) throw new Error("Subapp Job installationId 无效。")
    this.#removedInstallations.add(installationId)
    // 已经开始写入的提交需先收敛，之后扫描才能删除所有遗留任务。
    await this.#enqueues.get(installationId)
    const jobs: SubappJob[] = []
    for await (const job of this.#jobs()) if (job.installationId === installationId) jobs.push(job)
    await Promise.all(jobs.map(async job => await this.cancel(job.jobId)))
    await Promise.all(jobs.map(job => this.#runningTasks.get(job.jobId)))
    await Promise.all(jobs.map(async job => await rm(this.#file(job.jobId), { force: true })))
  }

  /** 暂停派发并等待运行中的任务停止；排队任务留待显式重新启用。 */
  async suspendInstallation(installationId: string): Promise<void> {
    this.pauseInstallation(installationId)
    await this.#enqueues.get(installationId)
    const running = [...this.#runningInstallations].filter(([, id]) => id === installationId).map(([jobId]) => jobId)
    await Promise.all(running.map(async jobId => await this.cancel(jobId)))
  }

  pauseInstallation(installationId: string): void {
    if (!installationIdPattern.test(installationId)) throw new Error("Subapp Job installationId 无效。")
    this.#suspendedInstallations.add(installationId)
  }

  resumeInstallation(installationId: string): void {
    this.#suspendedInstallations.delete(installationId)
  }

  /** 正常关闭时保存未完成的任务，供下一次启动恢复。 */
  beginShutdown(): void {
    this.#shuttingDown = true
    if (this.#wakeTimer !== undefined) clearTimeout(this.#wakeTimer)
    this.#wakeTimer = undefined
  }
  async waitForRunning(): Promise<void> { await Promise.allSettled([...this.#runningTasks.values()]) }

  /** 重启恢复：原来 running 的任务收敛为 queued；Host 决定何时 drain。 */
  async recover(): Promise<void> {
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(this.#root, { withFileTypes: true })).catch(error => (isMissing(error) ? [] : Promise.reject(error)))
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue
      const job = await this.get(entry.name.slice(0, -5))
      if (job?.state === "running") await this.#mutate(job.jobId, current => current?.state === "running" ? { ...current, state: "queued", updatedAt: Date.now() } : undefined)
    }
    void this.drain().catch(error => console.error("[subapp] Job 调度失败", error))
  }

  async drain(): Promise<void> {
    if (this.#shuttingDown) return
    if (this.#draining) { this.#drainAgain = true; return }
    this.#draining = true
    if (this.#wakeTimer !== undefined) clearTimeout(this.#wakeTimer)
    this.#wakeTimer = undefined
    try {
      let nextWakeAt: number | undefined
      do {
        this.#drainAgain = false
        nextWakeAt = undefined
        if (this.#running.size >= this.#concurrency) continue
        const queued = await this.#queued()
        for (const job of queued) {
          if (this.#shuttingDown || this.#removedInstallations.has(job.installationId) || this.#suspendedInstallations.has(job.installationId) || this.#running.has(job.jobId)) continue
          if (job.scheduledAt !== undefined) {
            if (!Number.isSafeInteger(job.scheduledAt) || job.scheduledAt < 0) continue
            if (job.scheduledAt > Date.now()) {
              nextWakeAt = Math.min(nextWakeAt ?? job.scheduledAt, job.scheduledAt)
              continue
            }
          }
          if (this.#running.size >= this.#concurrency) continue
          if ((this.#runningByInstallation.get(job.installationId) ?? 0) >= this.#perInstallationConcurrency) continue
          if (this.#canExecute !== undefined && !await this.#canExecute(job.installationId, job)) continue
          if (this.#shuttingDown || this.#removedInstallations.has(job.installationId) || this.#suspendedInstallations.has(job.installationId) || this.#running.has(job.jobId)) continue
          const task = this.#run(job)
          this.#runningTasks.set(job.jobId, task)
          void task.then(() => this.#runningTasks.delete(job.jobId), error => {
            this.#runningTasks.delete(job.jobId)
            console.error("[subapp] Job 调度失败", error)
          })
        }
      } while (this.#drainAgain)
      if (nextWakeAt !== undefined) this.#scheduleWake(nextWakeAt)
    } catch (error) {
      // 持久化任务仍在队列中；暂时的读取错误不应永久丢失唯一的定时唤醒。
      this.#scheduleWake(Date.now() + maxWakeDelayMs)
      throw error
    } finally {
      this.#draining = false
    }
  }

  #scheduleWake(at: number): void {
    if (this.#shuttingDown) return
    if (this.#wakeTimer !== undefined) clearTimeout(this.#wakeTimer)
    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = undefined
      void this.drain().catch(error => console.error("[subapp] Job 定时调度失败", error))
    }, Math.max(1, Math.min(at - Date.now(), maxWakeDelayMs)))
    this.#wakeTimer.unref()
  }

  async #run(job: SubappJob): Promise<void> {
    const controller = new AbortController()
    this.#running.set(job.jobId, controller)
    this.#runningInstallations.set(job.jobId, job.installationId)
    this.#runningByInstallation.set(job.installationId, (this.#runningByInstallation.get(job.installationId) ?? 0) + 1)
    let timedOut = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const started = await this.#mutate(job.jobId, current => current?.state === "queued" && (current.scheduledAt === undefined || (Number.isSafeInteger(current.scheduledAt) && current.scheduledAt >= 0 && current.scheduledAt <= Date.now())) && !controller.signal.aborted && !this.#cancelled.has(job.jobId) ? { ...current, state: "running", updatedAt: Date.now() } : undefined)
      if (started === undefined || controller.signal.aborted) return
      timeout = setTimeout(() => { timedOut = true; controller.abort() }, this.#maxRuntimeMs)
      await this.#executor.execute(job, controller.signal, async progress => await this.reportProgress(job.jobId, progress))
      const finished = await this.#mutate(job.jobId, current => current?.state !== "running" ? undefined : controller.signal.aborted
        ? { ...current, state: timedOut ? "failed" : "cancelled", updatedAt: Date.now(), ...(timedOut ? { error: { code: "job_timeout", message: "Subapp Job 超过运行时长上限。" } } : {}) }
        : current.recurrence === undefined ? { ...current, state: "succeeded", updatedAt: Date.now() } : nextRecurrence(current))
      if (finished?.state === "queued" && finished.recurrence !== undefined) {
        try { this.#onOccurrenceFinished?.({ jobId: finished.jobId, occurrenceId: occurrenceId(job), installationId: finished.installationId }) }
        catch (error) { console.error("[subapp] Job 周期结束通知失败", error) }
      }
    } catch (error) {
      await this.#mutate(job.jobId, current => {
        if (current?.state !== "running") return undefined
        if (this.#shuttingDown && !controller.signal.aborted) return { ...current, state: "queued", updatedAt: Date.now(), error: undefined }
        if (!controller.signal.aborted && current.attempt + 1 < this.#maxAttempts) return { ...current, state: "queued", attempt: current.attempt + 1, updatedAt: Date.now(), error: { code: "job_retry", message: "Subapp Job 将由 Host Scheduler 重试。" } }
        return { ...current, state: controller.signal.aborted && !timedOut ? "cancelled" : "failed", updatedAt: Date.now(), error: controller.signal.aborted && !timedOut ? undefined : { code: timedOut ? "job_timeout" : "job_failed", message: timedOut ? "Subapp Job 超过运行时长上限。" : error instanceof Error ? error.message : String(error) } }
      })
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      this.#running.delete(job.jobId)
      this.#runningInstallations.delete(job.jobId)
      const remaining = (this.#runningByInstallation.get(job.installationId) ?? 1) - 1
      if (remaining <= 0) this.#runningByInstallation.delete(job.installationId)
      else this.#runningByInstallation.set(job.installationId, remaining)
      void this.drain().catch(error => console.error("[subapp] Job 调度失败", error))
    }
  }

  async #mutate(jobId: string, update: (current: SubappJob | undefined) => SubappJob | undefined): Promise<SubappJob | undefined> {
    const previous = this.#mutations.get(jobId) ?? Promise.resolve()
    const operation = previous.then(async () => {
      const next = update(await this.get(jobId))
      if (next !== undefined) await this.#write(next)
      return next
    })
    const settled = operation.then(() => {}, () => {})
    this.#mutations.set(jobId, settled)
    try { return await operation } finally { if (this.#mutations.get(jobId) === settled) this.#mutations.delete(jobId) }
  }

  async #queued(): Promise<SubappJob[]> {
    const jobs: SubappJob[] = []
    for await (const job of this.#jobs()) if (job.state === "queued") jobs.push(job)
    return jobs.sort((a, b) => a.createdAt - b.createdAt)
  }

  async *#jobs(): AsyncGenerator<SubappJob> {
    const directory = await opendir(this.#root).catch(error => isMissing(error) ? undefined : Promise.reject(error))
    if (directory === undefined) return
    for await (const entry of directory) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue
      const job = await this.get(entry.name.slice(0, -5))
      if (job !== undefined) yield job
    }
  }

  async #write(job: SubappJob): Promise<void> {
    const target = this.#file(job.jobId)
    await mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(job)}\n`, "utf8")
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
    // rename 后状态已经提交，通知或审计失败不能再向调用方报告写入失败。
    const event = { jobId: job.jobId, occurrenceId: occurrenceId(job), installationId: job.installationId, state: job.state }
    try { this.#onEvent?.(event) }
    catch (error) { console.error("[subapp] Job 状态通知失败", error) }
    try {
      await mkdir(path.dirname(this.#auditFile), { recursive: true })
      await appendFile(this.#auditFile, `${JSON.stringify({ at: Date.now(), ...event })}\n`, "utf8")
    } catch (error) { console.error("[subapp] Job 审计记录写入失败", error) }
  }

  #file(jobId: string): string {
    if (!jobIdPattern.test(jobId)) throw new Error("Subapp Job ID 格式无效。")
    return path.join(this.#root, `${jobId}.json`)
  }
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
const isActive = (job: SubappJob): boolean => job.state === "queued" || job.state === "running"
const occurrenceId = (job: SubappJob): string => job.recurrence === undefined ? job.jobId : `${job.jobId}:${job.scheduledAt}`

/** 执行一个逾期周期后跳过其余错过的周期，避免宿主恢复后产生任务风暴。 */
const nextRecurrence = (job: SubappJob): SubappJob => {
  const now = Date.now()
  const at = job.scheduledAt
  const interval = job.recurrence?.everyMs
  if (at === undefined || !Number.isSafeInteger(at) || interval === undefined || !Number.isSafeInteger(interval) || interval < minRecurrenceMs || interval > maxRecurrenceMs) return { ...job, state: "failed", updatedAt: now, error: { code: "job_schedule_invalid", message: "Subapp Job 周期配置无效。" } }
  const nextAt = at + (Math.floor(Math.max(0, now - at) / interval) + 1) * interval
  if (!Number.isSafeInteger(nextAt)) return { ...job, state: "failed", updatedAt: now, error: { code: "job_schedule_invalid", message: "Subapp Job 下次计划时间无效。" } }
  return { ...job, state: "queued", scheduledAt: nextAt, lastSucceededAt: now, updatedAt: now, attempt: 0, progress: undefined, error: undefined }
}
