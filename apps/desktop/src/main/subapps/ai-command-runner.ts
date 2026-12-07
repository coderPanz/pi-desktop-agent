import { spawn } from "node:child_process"
import { appendFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappInstallation } from "@pi/shared-types"
import { SubappPackageError } from "./package-store.ts"

type Approval = { revalidate: () => Promise<boolean>; stillValid: () => boolean }

/** 首版只允许内置的只读 Git 状态命令，绝不接受程序名、参数或 shell。 */
export class SubappAiCommandRunner {
  readonly #root: string
  readonly #workspaceId: string
  readonly #dataRoot: string
  readonly #confirm: (input: { installation: SubappInstallation; signal: AbortSignal }) => Promise<Approval | undefined>
  #confirming = false

  constructor(input: { workspaceRoot: string; workspaceId: string; dataRoot: string; confirm: (input: { installation: SubappInstallation; signal: AbortSignal }) => Promise<Approval | undefined> }) {
    this.#root = path.resolve(input.workspaceRoot)
    this.#workspaceId = input.workspaceId
    this.#dataRoot = path.resolve(input.dataRoot)
    this.#confirm = input.confirm
  }

  async gitStatus(input: { installation: SubappInstallation; signal: AbortSignal }): Promise<string> {
    if (process.platform !== "darwin") throw new SubappPackageError("当前平台未启用 AI 命令沙箱。")
    const grant = input.installation.grant
    const scopes = grant.scopedCapabilities.find(capability => capability.name === "command.run")?.scopes ?? []
    if (!grant.capabilities.includes("command.run") || !scopes.includes(`workspace:${this.#workspaceId}`) || !scopes.includes("command:git-status") || scopes.some(scope => !scope.startsWith("workspace:") && !scope.startsWith("command:"))) throw new SubappPackageError("当前工作区的只读 Git 状态命令未获授权。")
    if (this.#confirming) throw new SubappPackageError("已有命令等待确认。")
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)])
    this.#confirming = true
    let approval: Approval | undefined
    try { approval = await unlessAborted(() => this.#confirm({ installation: input.installation, signal }), signal) }
    catch { approval = undefined }
    finally { this.#confirming = false }
    await this.#audit(input.installation.installationId, approval !== undefined && !signal.aborted)
    if (approval === undefined || signal.aborted) throw new SubappPackageError("命令未获确认或已取消。")
    let job: string | undefined
    let outcome = "failed"
    try {
      const root = await realpath(this.#root)
      const candidates = ["/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git"]
      let executable: string | undefined
      for (const candidate of candidates) {
        const resolved = await realpath(candidate).catch(() => undefined)
        if (resolved !== undefined && (await stat(resolved).catch(() => undefined))?.isFile()) { executable = resolved; break }
      }
      if (executable === undefined) throw new SubappPackageError("未找到受支持的系统 Git。")
      const jobsRoot = path.join(this.#dataRoot, "subapps", "ai-command-jobs")
      await mkdir(jobsRoot, { recursive: true, mode: 0o700 })
      job = await mkdtemp(path.join(jobsRoot, "job-"))
      const ancestors = new Set<string>()
      for (const entry of [root, executable, job]) {
        let directory = path.dirname(entry)
        for (;;) { ancestors.add(directory); const parent = path.dirname(directory); if (parent === directory) break; directory = parent }
      }
      const parameters: Record<string, string> = { ROOT: root, GIT: executable, JOB: job, GITDIR: path.dirname(executable) }
      const ancestorFilters = [...ancestors].map((directory, index) => { const key = `ANCESTOR_${index}`; parameters[key] = directory; return `(literal (param "${key}"))` }).join(" ")
      const profile = path.join(job, "sandbox.sb")
      await writeFile(profile, `(version 1)\n(allow default)\n(deny network*)\n(deny file-read*)\n(allow file-read-metadata ${ancestorFilters})\n(allow file-read* (subpath (param "ROOT")) (subpath (param "GITDIR")) (subpath (param "JOB")) (subpath "/System") (subpath "/usr/lib") (subpath "/dev"))\n(deny file-write*)\n(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))\n(deny process-fork)\n(deny process-exec)\n(allow process-exec (literal (param "GIT")))\n`, { mode: 0o600 })
      if (await unlessAborted(() => approval.revalidate(), signal) !== true || await realpath(this.#root) !== root || !approval.stillValid() || signal.aborted) throw new SubappPackageError("命令授权或工作区状态已变化。")
      const result = await runGit({ root, job, profile, parameters, executable, signal })
      outcome = "allowed"
      return result
    } finally {
      try { if (job !== undefined) await rm(job, { recursive: true, force: true }) }
      finally { try { await this.#auditOutcome(input.installation.installationId, outcome) } catch (error) { console.error("[subapp] 命令审计记录写入失败", error) } }
    }
  }

  async #audit(installationId: string, confirmed: boolean): Promise<void> {
    try {
      const file = path.join(this.#dataRoot, "subapps", "audit", "sdk.jsonl")
      await mkdir(path.dirname(file), { recursive: true })
      await appendFile(file, `${JSON.stringify({ at: Date.now(), installationId, source: "agent", operation: "command.git-status.confirmation", outcome: confirmed ? "allowed" : "denied" })}\n`, "utf8")
    } catch { throw new SubappPackageError("无法记录命令确认，已拒绝执行。") }
  }

  async #auditOutcome(installationId: string, outcome: string): Promise<void> {
    const file = path.join(this.#dataRoot, "subapps", "audit", "sdk.jsonl")
    await appendFile(file, `${JSON.stringify({ at: Date.now(), installationId, source: "agent", operation: "command.git-status", outcome })}\n`, "utf8")
  }
}

const unlessAborted = async <T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
  if (signal.aborted) return undefined
  let abort!: () => void
  const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined) })
  signal.addEventListener("abort", abort, { once: true })
  try { return signal.aborted ? undefined : await Promise.race([work(), cancelled]) }
  finally { signal.removeEventListener("abort", abort) }
}

const runGit = async (input: { root: string; job: string; profile: string; parameters: Record<string, string>; executable: string; signal: AbortSignal }): Promise<string> => {
  input.signal.throwIfAborted()
  return await new Promise<string>((resolve, reject) => {
    const args = Object.entries(input.parameters).flatMap(([key, value]) => ["-D", `${key}=${value}`])
    const child = spawn("/usr/bin/sandbox-exec", [...args, "-f", input.profile, input.executable, "--no-pager", "status", "--porcelain=v1", "--untracked-files=no"], {
      cwd: input.root, stdio: ["ignore", "pipe", "ignore"], env: {
        PATH: "/usr/bin:/bin", HOME: input.job, XDG_CONFIG_HOME: input.job, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
        GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: "/dev/null",
      },
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let excessive = false
    const abort = (): void => { child.kill("SIGKILL") }
    input.signal.addEventListener("abort", abort, { once: true })
    if (input.signal.aborted) abort()
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 65_536) { excessive = true; abort() }
      else chunks.push(chunk)
    })
    child.once("error", () => { input.signal.removeEventListener("abort", abort); reject(new SubappPackageError("无法启动隔离 Git 命令。")) })
    child.once("close", code => {
      input.signal.removeEventListener("abort", abort)
      if (code !== 0 || input.signal.aborted || excessive) reject(new SubappPackageError("Git 状态命令失败、取消或输出超过上限。"))
      else resolve(Buffer.concat(chunks).toString("utf8"))
    })
  })
}
