import { SubappResourceLedger } from "./resource-ledger.ts"
import type { SubappJob } from "@pi/shared-types"

export type SubappJobResource = "aiTokens" | "networkBytes" | "blobBytes"

export class SubappResourceQuotaError extends Error {
  readonly code = "resource_quota_exceeded"
}

/** 持久账本按 UTC 日累计 installation 用量，并按 Job 周期累计任务用量。 */
export class SubappJobResourceGovernor {
  readonly #installation = new Map<string, Map<SubappJobResource, number>>()
  readonly #job = new Map<string, Map<SubappJobResource, number>>()
  readonly #jobInstallation = new Map<string, string>()
  readonly #jobOccurrences = new Map<string, string>()
  readonly #jobRequests = new Map<string, number>()
  readonly #releasePending = new Map<string, { jobId: string; occurrenceId: string }>()
  readonly #completed = new Map<string, { installationId: string; values: Map<SubappJobResource, number> }>()
  readonly #limits: Record<SubappJobResource, { installation: number; job: number }>
  readonly #ledger?: SubappResourceLedger

  constructor(limits: Partial<Record<SubappJobResource, Partial<{ installation: number; job: number }>>> = {}, options: { dataRoot?: string } = {}) {
    this.#limits = {
      aiTokens: { installation: limits.aiTokens?.installation ?? 200_000, job: limits.aiTokens?.job ?? 40_000 },
      networkBytes: { installation: limits.networkBytes?.installation ?? 20 * 1024 * 1024, job: limits.networkBytes?.job ?? 2 * 1024 * 1024 },
      blobBytes: { installation: limits.blobBytes?.installation ?? 50 * 1024 * 1024, job: limits.blobBytes?.job ?? 5 * 1024 * 1024 },
    }
    if (options.dataRoot !== undefined) this.#ledger = new SubappResourceLedger(options.dataRoot)
  }

  charge(input: { installationId: string; jobId?: string; occurrenceId?: string; resource: SubappJobResource; amount: number; consumed?: boolean }): void {
    if (!Number.isSafeInteger(input.amount) || input.amount < 0) throw new Error("Subapp Job 资源用量无效。")
    const limit = this.#limits[input.resource]
    const exceeded = (current: number): boolean => input.amount === 0 ? current >= limit.installation : current + input.amount > limit.installation
    const jobExceeded = (current: number): boolean => input.jobId !== undefined && (input.amount === 0 ? current >= limit.job : current + input.amount > limit.job)
    const check = (installation: number, job: number): void => {
      if (!input.consumed && exceeded(installation)) throw new SubappResourceQuotaError(`Subapp installation ${input.resource} 配额不足。`)
      if (!input.consumed && jobExceeded(job)) throw new SubappResourceQuotaError(`Subapp Job ${input.resource} 配额不足。`)
    }
    const current = this.#ledger === undefined
      ? { installation: this.#usage(this.#installation, input.installationId, input.resource), job: input.jobId === undefined ? 0 : this.#usage(this.#job, input.jobId, input.resource) }
      : this.#ledger.charge(input, check)
    if (this.#ledger === undefined) {
      check(current.installation, current.job)
      this.#set(this.#installation, input.installationId, input.resource, current.installation + input.amount)
    }
    if (input.jobId !== undefined) {
      this.#set(this.#job, input.jobId, input.resource, current.job + input.amount)
      this.#jobInstallation.set(input.jobId, input.installationId)
      this.#jobOccurrences.set(input.jobId, input.occurrenceId ?? input.jobId)
    }
    if (exceeded(current.installation)) throw new SubappResourceQuotaError(`Subapp installation ${input.resource} 配额不足。`)
    if (jobExceeded(current.job)) throw new SubappResourceQuotaError(`Subapp Job ${input.resource} 配额不足。`)
  }

  installationUsage(installationId: string): Readonly<Record<SubappJobResource, number>> {
    if (this.#ledger !== undefined) return this.#ledger.usage(installationId)
    const values = this.#installation.get(installationId)
    return { aiTokens: values?.get("aiTokens") ?? 0, networkBytes: values?.get("networkBytes") ?? 0, blobBytes: values?.get("blobBytes") ?? 0 }
  }

  usage(jobId: string): Readonly<Record<SubappJobResource, number>> {
    const occurrence = this.#jobOccurrences.get(jobId)
    if (this.#ledger !== undefined && occurrence !== undefined) {
      const row = this.#ledger.jobUsage(jobId, occurrence)
      if (row !== undefined) return { aiTokens: row.aiTokens, networkBytes: row.networkBytes, blobBytes: row.blobBytes }
    }
    const values = this.#job.get(jobId) ?? this.#completed.get(jobId)?.values
    return { aiTokens: values?.get("aiTokens") ?? 0, networkBytes: values?.get("networkBytes") ?? 0, blobBytes: values?.get("blobBytes") ?? 0 }
  }

  /** 启动恢复期间清除已结束或已进入下一周期的账本；活动周期必须保留累计用量。 */
  async reconcileJobs(getJob: (jobId: string) => Promise<SubappJob | undefined>): Promise<void> {
    if (this.#ledger === undefined) return
    let after: { jobId: string; occurrenceId: string } | undefined
    for (;;) {
      const rows = this.#ledger.jobKeys(after)
      if (rows.length === 0) return
      for (const row of rows) {
        const job = await getJob(row.jobId)
        if (job !== undefined && job.installationId !== row.installationId) throw new Error("Subapp Job 资源账本所属实例不匹配。")
        if (job !== undefined && (job.state === "queued" || job.state === "running")) {
          if (job.recurrence !== undefined && (!Number.isSafeInteger(job.scheduledAt) || job.scheduledAt! < 0)) throw new Error("Subapp Job 周期配置无效，无法清理资源账本。")
          const current = job.recurrence === undefined ? job.jobId : `${job.jobId}:${job.scheduledAt}`
          if (row.occurrenceId === current) continue
        }
        this.#ledger.releaseJob(row.jobId, row.occurrenceId)
      }
      after = rows[rows.length - 1]
    }
  }

  /** 任务结束后，等待该周期已经进入 Broker 的操作完成，再清除对应账本。 */
  beginJobRequest(jobId: string, occurrenceId: string): () => void {
    const key = JSON.stringify([jobId, occurrenceId])
    this.#jobRequests.set(key, (this.#jobRequests.get(key) ?? 0) + 1)
    return () => {
      const remaining = (this.#jobRequests.get(key) ?? 1) - 1
      if (remaining > 0) { this.#jobRequests.set(key, remaining); return }
      this.#jobRequests.delete(key)
      const pending = this.#releasePending.get(key)
      if (pending !== undefined) { this.#releasePending.delete(key); this.#releaseJob(pending.jobId, pending.occurrenceId) }
    }
  }

  releaseJob(jobId: string, occurrenceId: string = jobId): void {
    const key = JSON.stringify([jobId, occurrenceId])
    if ((this.#jobRequests.get(key) ?? 0) > 0) { this.#releasePending.set(key, { jobId, occurrenceId }); return }
    this.#releaseJob(jobId, occurrenceId)
  }

  #releaseJob(jobId: string, occurrenceId: string): void {
    const row = this.#ledger?.jobUsage(jobId, occurrenceId)
    const currentOccurrence = this.#jobOccurrences.get(jobId)
    const usage = row === undefined ? this.usage(jobId) : { aiTokens: row.aiTokens, networkBytes: row.networkBytes, blobBytes: row.blobBytes }
    this.#ledger?.releaseJob(jobId, occurrenceId)
    const values = this.#job.get(jobId)
    const installationId = row?.installationId ?? (currentOccurrence === occurrenceId ? this.#jobInstallation.get(jobId) : undefined)
    if (currentOccurrence === occurrenceId) {
      this.#job.delete(jobId)
      this.#jobInstallation.delete(jobId)
      this.#jobOccurrences.delete(jobId)
    }
    if ((values === undefined && row === undefined) || installationId === undefined) return
    // 已结束任务只保留有限条诊断记录；不再作为配额账本增长。
    this.#completed.set(jobId, { installationId, values: new Map(Object.entries(usage) as [SubappJobResource, number][]) })
    while (this.#completed.size > 256) this.#completed.delete(this.#completed.keys().next().value!)
  }

  removeInstallation(installationId: string): void {
    this.#ledger?.removeInstallation(installationId)
    this.#installation.delete(installationId)
    for (const [jobId, owner] of this.#jobInstallation) if (owner === installationId) { this.#jobInstallation.delete(jobId); this.#jobOccurrences.delete(jobId); this.#job.delete(jobId) }
    for (const [jobId, record] of this.#completed) if (record.installationId === installationId) this.#completed.delete(jobId)
  }

  close(): void { this.#ledger?.close() }

  #usage(source: Map<string, Map<SubappJobResource, number>>, key: string, resource: SubappJobResource): number { return source.get(key)?.get(resource) ?? 0 }
  #set(source: Map<string, Map<SubappJobResource, number>>, key: string, resource: SubappJobResource, value: number): void { const values = source.get(key) ?? new Map<SubappJobResource, number>(); values.set(resource, value); source.set(key, values) }
}
