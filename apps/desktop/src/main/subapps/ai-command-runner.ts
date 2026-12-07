import { spawn } from "node:child_process"
import { appendFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappInstallation } from "@pi/shared-types"
import { SubappPackageError } from "./package-store.ts"

type Approval = { revalidate: () => Promise<boolean>; stillValid: () => boolean }
type CommandConfirmation = { installation: SubappInstallation; signal: AbortSignal; kind: "git-status" } | { installation: SubappInstallation; signal: AbortSignal; kind: "read-only"; program: string; args: readonly string[] }
const readOnlyPrograms: Readonly<Record<string, string>> = Object.freeze({ cat: "/bin/cat", grep: "/usr/bin/grep", head: "/usr/bin/head", tail: "/usr/bin/tail", wc: "/usr/bin/wc", cut: "/usr/bin/cut", sort: "/usr/bin/sort", uniq: "/usr/bin/uniq", diff: "/usr/bin/diff" })

/** 只允许运行固定系统工具，不通过 shell 解释参数。 */
export class SubappAiCommandRunner {
  readonly #root: string
  readonly #workspaceId: string
  readonly #dataRoot: string
  readonly #confirm: (input: CommandConfirmation) => Promise<Approval | undefined>
  #confirming = false

  constructor(input: { workspaceRoot: string; workspaceId: string; dataRoot: string; confirm: (input: CommandConfirmation) => Promise<Approval | undefined> }) {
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
    try { approval = await unlessAborted(() => this.#confirm({ installation: input.installation, signal, kind: "git-status" }), signal) }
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
      await writeFile(profile, `(version 1)\n(allow default)\n(deny network*)\n(deny file-read*)\n(allow file-read-metadata ${ancestorFilters} (literal "/System") (literal "/usr") (literal "/dev"))\n(allow file-read* (subpath (param "ROOT")) (subpath (param "GITDIR")) (subpath (param "JOB")) (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))\n(deny file-write*)\n(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))\n(deny process-fork)\n(deny process-exec)\n(allow process-exec (literal (param "GIT")))\n`, { mode: 0o600 })
      if (await unlessAborted(() => approval.revalidate(), signal) !== true || await realpath(this.#root) !== root || !approval.stillValid() || signal.aborted) throw new SubappPackageError("命令授权或工作区状态已变化。")
      const result = await runGit({ root, job, profile, parameters, executable, signal })
      outcome = "allowed"
      return result
    } finally {
      try { if (job !== undefined) await rm(job, { recursive: true, force: true }) }
      finally { try { await this.#auditOutcome(input.installation.installationId, outcome) } catch (error) { console.error("[subapp] 命令审计记录写入失败", error) } }
    }
  }

  async runReadOnly(input: { installation: SubappInstallation; program: string; args: readonly string[]; signal: AbortSignal }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (process.platform !== "darwin") throw new SubappPackageError("当前平台未启用 AI 命令沙箱。")
    const candidate = Object.hasOwn(readOnlyPrograms, input.program) ? readOnlyPrograms[input.program] : undefined
    if (candidate === undefined || !Array.isArray(input.args) || input.args.length > 32 || input.args.some(arg => typeof arg !== "string" || Buffer.byteLength(arg, "utf8") > 1024 || hasUnsafeCharacters(arg)) || Buffer.byteLength(JSON.stringify(input.args), "utf8") > 8192) throw new SubappPackageError("只读命令或参数无效。")
    const args = [...input.args]
    const grant = input.installation.grant
    const commandScopes = grant.scopedCapabilities.find(capability => capability.name === "command.run")?.scopes ?? []
    const readScopes = grant.scopedCapabilities.find(capability => capability.name === "workspace.read")?.scopes ?? []
    if (!grant.capabilities.includes("command.run") || !grant.capabilities.includes("workspace.read") || !commandScopes.includes(`workspace:${this.#workspaceId}`) || !commandScopes.includes(`command:${input.program}`) || commandScopes.some(scope => !scope.startsWith("workspace:") && !scope.startsWith("command:")) || !readScopes.includes(`workspace:${this.#workspaceId}`)) throw new SubappPackageError("当前工作区的只读命令或读取权限未获授权。")
    const root = await realpath(this.#root)
    const allowedRoots = await this.#readRoots(root, readScopes)
    if (this.#confirming) throw new SubappPackageError("已有命令等待确认。")
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)])
    this.#confirming = true
    let approval: Approval | undefined
    try { approval = await unlessAborted(() => this.#confirm({ installation: input.installation, signal, kind: "read-only", program: input.program, args }), signal) }
    catch { approval = undefined }
    finally { this.#confirming = false }
    await this.#audit(input.installation.installationId, approval !== undefined && !signal.aborted, `read-only.${input.program}`)
    if (approval === undefined || signal.aborted) throw new SubappPackageError("命令未获确认或已取消。")
    let job: string | undefined
    let outcome = "failed"
    try {
      const executable = await realpath(candidate).catch(() => undefined)
      if (executable === undefined || !(await stat(executable).catch(() => undefined))?.isFile()) throw new SubappPackageError("未找到受支持的系统程序。")
      const jobsRoot = path.join(this.#dataRoot, "subapps", "ai-command-jobs")
      await mkdir(jobsRoot, { recursive: true, mode: 0o700 })
      job = await mkdtemp(path.join(jobsRoot, "job-"))
      const parameters: Record<string, string> = { ROOT: root, PROGRAM: executable, JOB: job }
      const ancestors = new Set<string>()
      for (const entry of [root, executable, job, ...allowedRoots]) {
        let directory = path.dirname(entry)
        for (;;) { ancestors.add(directory); const parent = path.dirname(directory); if (parent === directory) break; directory = parent }
      }
      const metadata = [...ancestors, root].map((directory, index) => { const key = `ANCESTOR_${index}`; parameters[key] = directory; return `(literal (param "${key}"))` }).join(" ")
      const readable = allowedRoots.map((directory, index) => { const key = `READ_${index}`; parameters[key] = directory; return `(literal (param "${key}")) (subpath (param "${key}"))` }).join(" ")
      const profile = path.join(job, "sandbox.sb")
      await writeFile(profile, `(version 1)\n(allow default)\n(deny network*)\n(deny file-read*)\n(allow file-read-metadata ${metadata} (literal "/System") (literal "/usr") (literal "/dev"))\n(allow file-read* ${readable} (literal (param "PROGRAM")) (subpath (param "JOB")) (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))\n(deny file-write*)\n(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))\n(deny process-fork)\n(deny process-exec)\n(allow process-exec (literal (param "PROGRAM")))\n`, { mode: 0o600 })
      if (await unlessAborted(() => approval.revalidate(), signal) !== true || await realpath(this.#root) !== root || JSON.stringify(await this.#readRoots(root, readScopes)) !== JSON.stringify(allowedRoots) || !approval.stillValid() || signal.aborted) throw new SubappPackageError("命令授权或工作区状态已变化。")
      const result = await runReadOnlyProgram({ root, job, profile, parameters, executable, args, signal })
      outcome = "allowed"
      return result
    } finally {
      try { if (job !== undefined) await rm(job, { recursive: true, force: true }) }
      finally { try { await this.#auditOutcome(input.installation.installationId, outcome, `read-only.${input.program}`) } catch (error) { console.error("[subapp] 命令审计记录写入失败", error) } }
    }
  }

  async #readRoots(root: string, scopes: readonly string[]): Promise<string[]> {
    if (scopes.some(scope => scope.startsWith("workspace:") && scope !== `workspace:${this.#workspaceId}`)) throw new SubappPackageError("工作区读取授权无效。")
    const paths = scopes.filter(scope => !scope.startsWith("workspace:"))
    if (paths.length > 16) throw new SubappPackageError("工作区读取范围过多。")
    if (paths.length === 0) return [root]
    const resolved: string[] = []
    for (const value of paths) {
      if (value.length === 0 || path.isAbsolute(value) || value.includes("\\") || value.split("/").some(part => part === "" || part === "." || part === "..") || hasUnsafeCharacters(value)) throw new SubappPackageError("工作区读取范围无效。")
      const actual = await realpath(path.resolve(root, value)).catch(() => { throw new SubappPackageError("工作区读取范围不存在。") })
      if (actual !== root && !actual.startsWith(`${root}${path.sep}`)) throw new SubappPackageError("工作区读取范围越界。")
      resolved.push(actual)
    }
    return [...new Set(resolved)].sort()
  }

  async #audit(installationId: string, confirmed: boolean, operation = "git-status"): Promise<void> {
    try {
      const file = path.join(this.#dataRoot, "subapps", "audit", "sdk.jsonl")
      await mkdir(path.dirname(file), { recursive: true })
      await appendFile(file, `${JSON.stringify({ at: Date.now(), installationId, source: "agent", operation: `command.${operation}.confirmation`, outcome: confirmed ? "allowed" : "denied" })}\n`, "utf8")
    } catch { throw new SubappPackageError("无法记录命令确认，已拒绝执行。") }
  }

  async #auditOutcome(installationId: string, outcome: string, operation = "git-status"): Promise<void> {
    const file = path.join(this.#dataRoot, "subapps", "audit", "sdk.jsonl")
    await appendFile(file, `${JSON.stringify({ at: Date.now(), installationId, source: "agent", operation: `command.${operation}`, outcome })}\n`, "utf8")
  }
}

const hasUnsafeCharacters = (value: string): boolean => [...value].some(character => {
  const code = character.codePointAt(0)!
  return code < 32 || (code >= 127 && code <= 159) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
})

const unlessAborted = async <T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
  if (signal.aborted) return undefined
  let abort!: () => void
  const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined) })
  signal.addEventListener("abort", abort, { once: true })
  try { return signal.aborted ? undefined : await Promise.race([work(), cancelled]) }
  finally { signal.removeEventListener("abort", abort) }
}

const runReadOnlyProgram = async (input: { root: string; job: string; profile: string; parameters: Record<string, string>; executable: string; args: readonly string[]; signal: AbortSignal }): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  input.signal.throwIfAborted()
  return await new Promise((resolve, reject) => {
    const parameters = Object.entries(input.parameters).flatMap(([key, value]) => ["-D", `${key}=${value}`])
    const child = spawn("/usr/bin/sandbox-exec", [...parameters, "-f", input.profile, input.executable, ...input.args], {
      cwd: input.root, stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: input.job, TMPDIR: input.job, LC_ALL: "C" },
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let bytes = 0
    let excessive = false
    const abort = (): void => { child.kill("SIGKILL") }
    input.signal.addEventListener("abort", abort, { once: true })
    if (input.signal.aborted) abort()
    const collect = (target: Buffer[], chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > 65_536) { excessive = true; abort() }
      else target.push(chunk)
    }
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk))
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk))
    child.once("error", () => { input.signal.removeEventListener("abort", abort); reject(new SubappPackageError("无法启动隔离只读命令。")) })
    child.once("close", code => {
      input.signal.removeEventListener("abort", abort)
      if (code === null || input.signal.aborted || excessive) reject(new SubappPackageError("只读命令失败、取消或输出超过上限。"))
      else resolve({ exitCode: code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
    })
  })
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
