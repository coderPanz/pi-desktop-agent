export type SubappJobResource = "aiTokens" | "networkBytes" | "blobBytes"

/** Job 与 installation 双重资源账本；Broker / AI runner 接入时必须先 reserve，再执行副作用。 */
export class SubappJobResourceGovernor {
  readonly #installation = new Map<string, Map<SubappJobResource, number>>()
  readonly #job = new Map<string, Map<SubappJobResource, number>>()
  readonly #jobInstallation = new Map<string, string>()
  readonly #completed = new Map<string, { installationId: string; values: Map<SubappJobResource, number> }>()
  readonly #limits: Record<SubappJobResource, { installation: number; job: number }>

  constructor(limits: Partial<Record<SubappJobResource, Partial<{ installation: number; job: number }>>> = {}) {
    this.#limits = {
      aiTokens: { installation: limits.aiTokens?.installation ?? 200_000, job: limits.aiTokens?.job ?? 40_000 },
      networkBytes: { installation: limits.networkBytes?.installation ?? 20 * 1024 * 1024, job: limits.networkBytes?.job ?? 2 * 1024 * 1024 },
      blobBytes: { installation: limits.blobBytes?.installation ?? 50 * 1024 * 1024, job: limits.blobBytes?.job ?? 5 * 1024 * 1024 },
    }
  }

  charge(input: { installationId: string; jobId: string; resource: SubappJobResource; amount: number }): void {
    if (!Number.isSafeInteger(input.amount) || input.amount < 0) throw new Error("Subapp Job 资源用量无效。")
    const limit = this.#limits[input.resource]
    const installation = this.#usage(this.#installation, input.installationId, input.resource)
    const job = this.#usage(this.#job, input.jobId, input.resource)
    if (installation + input.amount > limit.installation) throw new Error(`Subapp installation ${input.resource} 配额不足。`)
    if (job + input.amount > limit.job) throw new Error(`Subapp Job ${input.resource} 配额不足。`)
    this.#set(this.#installation, input.installationId, input.resource, installation + input.amount)
    this.#set(this.#job, input.jobId, input.resource, job + input.amount)
    this.#jobInstallation.set(input.jobId, input.installationId)
  }

  usage(jobId: string): Readonly<Record<SubappJobResource, number>> {
    const values = this.#job.get(jobId) ?? this.#completed.get(jobId)?.values
    return { aiTokens: values?.get("aiTokens") ?? 0, networkBytes: values?.get("networkBytes") ?? 0, blobBytes: values?.get("blobBytes") ?? 0 }
  }

  releaseJob(jobId: string): void {
    const values = this.#job.get(jobId)
    const installationId = this.#jobInstallation.get(jobId)
    this.#job.delete(jobId)
    this.#jobInstallation.delete(jobId)
    if (values === undefined || installationId === undefined) return
    // 已结束任务只保留有限条诊断记录；不再作为配额账本增长。
    this.#completed.set(jobId, { installationId, values })
    while (this.#completed.size > 256) this.#completed.delete(this.#completed.keys().next().value!)
  }

  removeInstallation(installationId: string): void {
    this.#installation.delete(installationId)
    for (const [jobId, record] of this.#completed) if (record.installationId === installationId) this.#completed.delete(jobId)
  }

  #usage(source: Map<string, Map<SubappJobResource, number>>, key: string, resource: SubappJobResource): number { return source.get(key)?.get(resource) ?? 0 }
  #set(source: Map<string, Map<SubappJobResource, number>>, key: string, resource: SubappJobResource, value: number): void { const values = source.get(key) ?? new Map<SubappJobResource, number>(); values.set(resource, value); source.set(key, values) }
}
