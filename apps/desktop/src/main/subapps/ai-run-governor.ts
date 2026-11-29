export interface SubappAiRunLimits {
  maxConcurrentPerInstallation: number
  maxDurationMs: number
  maxChargedTokensPerInstallation: number
}

export class SubappAiQuotaError extends Error {
  readonly code = "ai_quota_exceeded"
}

export interface SubappAiRunLease {
  readonly installationId: string
  readonly sessionName: string
  readonly signal: AbortSignal
  close(chargedTokens: number): void
}

const defaults: SubappAiRunLimits = { maxConcurrentPerInstallation: 1, maxDurationMs: 5 * 60_000, maxChargedTokensPerInstallation: 200_000 }

/** Host 侧 AI run 配额；Service/UI 不能自行延长 timer 或伪造 token 用量。 */
export class SubappAiRunGovernor {
  readonly #limits: SubappAiRunLimits
  readonly #active = new Map<string, number>()
  readonly #charged = new Map<string, number>()

  constructor(limits: Partial<SubappAiRunLimits> = {}) {
    this.#limits = { ...defaults, ...limits }
  }

  acquire(installationId: string, sessionName: string): SubappAiRunLease {
    const active = this.#active.get(installationId) ?? 0
    if (active >= this.#limits.maxConcurrentPerInstallation) throw new SubappAiQuotaError("Subapp AI 并发 run 超过 installation 配额。")
    if ((this.#charged.get(installationId) ?? 0) >= this.#limits.maxChargedTokensPerInstallation)
      throw new SubappAiQuotaError("Subapp AI token 配额已耗尽。")
    this.#active.set(installationId, active + 1)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new SubappAiQuotaError("Subapp AI run 超过时长配额。")), this.#limits.maxDurationMs)
    let closed = false
    return {
      installationId, sessionName, signal: controller.signal,
      close: (chargedTokens: number): void => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        this.#active.set(installationId, Math.max(0, (this.#active.get(installationId) ?? 1) - 1))
        if (!Number.isSafeInteger(chargedTokens) || chargedTokens < 0) throw new SubappAiQuotaError("Subapp AI token 用量无效。")
        this.#charged.set(installationId, Math.min(this.#limits.maxChargedTokensPerInstallation, (this.#charged.get(installationId) ?? 0) + chargedTokens))
      },
    }
  }

  usage(installationId: string): { active: number; chargedTokens: number } {
    return { active: this.#active.get(installationId) ?? 0, chargedTokens: this.#charged.get(installationId) ?? 0 }
  }
}
