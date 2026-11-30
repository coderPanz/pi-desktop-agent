export type SubappJobResource = "aiTokens" | "networkBytes" | "blobBytes"

/** Job 与 installation 双重资源账本；Broker / AI runner 接入时必须先 reserve，再执行副作用。 */
export class SubappJobResourceGovernor {
  readonly #installation = new Map<string, Map<SubappJobResource, number>>()
  readonly #job = new Map<string, Map<SubappJobResource, number>>()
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
  }

  usage(jobId: string): Readonly<Record<SubappJobResource, number>> {
    const values = this.#job.get(jobId)
    return { aiTokens: values?.get("aiTokens") ?? 0, networkBytes: values?.get("networkBytes") ?? 0, blobBytes: values?.get("blobBytes") ?? 0 }
  }

  #usage(source: Map<string, Map<SubappJobResource, number>>, key: string, resource: SubappJobResource): number { return source.get(key)?.get(resource) ?? 0 }
  #set(source: Map<string, Map<SubappJobResource, number>>, key: string, resource: SubappJobResource, value: number): void { const values = source.get(key) ?? new Map<SubappJobResource, number>(); values.set(resource, value); source.set(key, values) }
}
