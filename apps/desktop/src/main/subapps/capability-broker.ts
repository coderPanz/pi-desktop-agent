import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"

export type BrokerSource = "ui" | "service" | "agent"

export interface BrokerContext {
  installationId: string
  workspaceId: string
  source: BrokerSource
}

export interface CommandRule {
  program: string
  args: readonly string[]
}

export interface NetworkRule {
  hosts: readonly string[]
  methods: readonly string[]
}

/** 每一层都只能收窄权限；缺失字段等于拒绝。 */
export interface CapabilitySet {
  contexts?: readonly BrokerSource[]
  files?: {
    workspaceRead?: boolean
    workspaceWrite?: boolean
  }
  commands?: readonly CommandRule[]
  network?: NetworkRule
}

export interface BrokerAuditEvent {
  at: number
  capability: "workspace.read" | "workspace.write" | "command.run" | "network.fetch"
  context: BrokerContext
  detail: Record<string, string>
  outcome: "allowed" | "denied" | "failed"
  reason?: string
}

export class CapabilityDeniedError extends Error {
  readonly code = "capability_denied"

  constructor(message: string) {
    super(message)
    this.name = "CapabilityDeniedError"
  }
}

export interface CapabilityBrokerOptions {
  installationId: string
  workspaceId: string
  workspaceRoot: string
  requested: CapabilitySet
  grant: CapabilitySet
  policy: CapabilitySet
  fetcher?: typeof fetch
  now?: () => number
}

export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

const isSameCommand = (left: CommandRule, right: CommandRule): boolean =>
  left.program === right.program &&
  left.args.length === right.args.length &&
  left.args.every((argument, index) => argument === right.args[index])

const hasCommand = (set: CapabilitySet, command: CommandRule): boolean =>
  set.commands?.some(rule => isSameCommand(rule, command)) === true

const hasNetworkPermission = (set: CapabilitySet, host: string, method: string): boolean =>
  set.network?.hosts.some(item => item.toLowerCase() === host) === true &&
  set.network?.methods.some(item => item.toUpperCase() === method) === true

/**
 * Main Process Capability Broker 的 P0 实现。
 *
 * 真实权限永远是 requested ∩ grant ∩ policy ∩ context；调用方传入的路径、installationId
 * 和命令都不能越过此处的重新校验。
 */
export class CapabilityBroker {
  readonly #installationId: string
  readonly #workspaceId: string
  readonly #workspaceRoot: string
  readonly #requested: CapabilitySet
  readonly #policy: CapabilitySet
  readonly #fetcher: typeof fetch
  readonly #now: () => number
  #grant: CapabilitySet
  readonly #audit: BrokerAuditEvent[] = []

  constructor(options: CapabilityBrokerOptions) {
    this.#installationId = options.installationId
    this.#workspaceId = options.workspaceId
    this.#workspaceRoot = path.resolve(options.workspaceRoot)
    this.#requested = options.requested
    this.#grant = options.grant
    this.#policy = options.policy
    this.#fetcher = options.fetcher ?? fetch
    this.#now = options.now ?? Date.now
  }

  get auditEvents(): readonly BrokerAuditEvent[] {
    return this.#audit
  }

  /** 授权撤销后，下一次操作立即按新授权失败关闭。 */
  setGrant(grant: CapabilitySet): void {
    this.#grant = grant
  }

  async readWorkspace(context: BrokerContext, relativePath: string): Promise<string> {
    return await this.#perform("workspace.read", context, { path: relativePath }, async () => {
      this.#assertContext(context)
      this.#assertFilePermission("workspaceRead")
      return await readFile(this.#resolveWorkspacePath(relativePath), "utf8")
    })
  }

  async writeWorkspace(context: BrokerContext, relativePath: string, content: string): Promise<void> {
    await this.#perform("workspace.write", context, { path: relativePath }, async () => {
      this.#assertContext(context)
      this.#assertFilePermission("workspaceWrite")
      await writeFile(this.#resolveWorkspacePath(relativePath), content, "utf8")
    })
  }

  async runCommand(
    context: BrokerContext,
    command: CommandRule,
    options: { timeoutMs?: number; maxOutputBytes?: number } = {},
  ): Promise<CommandResult> {
    return await this.#perform("command.run", context, { program: command.program }, async () => {
      this.#assertContext(context)
      if (![this.#requested, this.#grant, this.#policy].every(set => hasCommand(set, command)))
        throw new CapabilityDeniedError("命令不在 manifest、用户授权或宿主策略共同允许的结构化 allowlist 中。")
      return await this.#spawn(command, options.timeoutMs ?? 5_000, options.maxOutputBytes ?? 64 * 1024)
    })
  }

  async fetch(
    context: BrokerContext,
    request: { url: string; method?: string },
  ): Promise<Response> {
    const method = (request.method ?? "GET").toUpperCase()
    return await this.#perform("network.fetch", context, { url: request.url, method }, async () => {
      this.#assertContext(context)
      const url = new URL(request.url)
      if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new CapabilityDeniedError("Network Broker 只允许 http / https URL。")
      const host = url.hostname.toLowerCase()
      if (![this.#requested, this.#grant, this.#policy].every(set => hasNetworkPermission(set, host, method)))
        throw new CapabilityDeniedError("网络主机或方法不在 manifest、用户授权与宿主策略共同 allowlist 中。")
      return await this.#fetcher(url, { method })
    })
  }

  async #perform<T>(
    capability: BrokerAuditEvent["capability"],
    context: BrokerContext,
    detail: Record<string, string>,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await operation()
      this.#audit.push({ at: this.#now(), capability, context, detail, outcome: "allowed" })
      return result
    } catch (error) {
      this.#audit.push({
        at: this.#now(),
        capability,
        context,
        detail,
        outcome: error instanceof CapabilityDeniedError ? "denied" : "failed",
        reason: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  #assertContext(context: BrokerContext): void {
    if (context.installationId !== this.#installationId || context.workspaceId !== this.#workspaceId)
      throw new CapabilityDeniedError("请求的 installation 或 workspace 不属于此 Capability Broker。")
    if (![this.#requested, this.#grant, this.#policy].every(set => set.contexts?.includes(context.source) === true))
      throw new CapabilityDeniedError("当前执行上下文没有被共同授权。")
  }

  #assertFilePermission(permission: "workspaceRead" | "workspaceWrite"): void {
    if (![this.#requested, this.#grant, this.#policy].every(set => set.files?.[permission] === true))
      throw new CapabilityDeniedError("工作区文件能力未被 manifest、用户授权和宿主策略共同允许。")
  }

  #resolveWorkspacePath(relativePath: string): string {
    if (relativePath.length === 0 || path.isAbsolute(relativePath))
      throw new CapabilityDeniedError("只允许 workspace scope 内的相对路径。")
    const target = path.resolve(this.#workspaceRoot, relativePath)
    if (!target.startsWith(`${this.#workspaceRoot}${path.sep}`))
      throw new CapabilityDeniedError("路径越出了授权 workspace scope。")
    return target
  }

  #spawn(command: CommandRule, timeoutMs: number, maxOutputBytes: number): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command.program, [...command.args], {
        cwd: this.#workspaceRoot,
        env: { PATH: process.env.PATH ?? "" },
        shell: false,
        windowsHide: true,
      })
      let stdout = ""
      let stderr = ""
      let settled = false
      const settle = (callback: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        callback()
      }
      const append = (target: "stdout" | "stderr", chunk: Buffer): void => {
        if (stdout.length + stderr.length + chunk.length > maxOutputBytes) {
          child.kill()
          settle(() => reject(new Error("命令输出超过 Broker 限额。")))
          return
        }
        if (target === "stdout") stdout += chunk.toString("utf8")
        else stderr += chunk.toString("utf8")
      }
      const timeout = setTimeout(() => {
        child.kill()
        settle(() => reject(new Error("命令执行超过 Broker 时限。")))
      }, timeoutMs)
      child.stdout.on("data", chunk => append("stdout", chunk as Buffer))
      child.stderr.on("data", chunk => append("stderr", chunk as Buffer))
      child.once("error", error => settle(() => reject(error)))
      child.once("close", code => settle(() => resolve({ exitCode: code ?? -1, stdout, stderr })))
    })
  }
}
