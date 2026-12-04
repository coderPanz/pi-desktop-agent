import { spawn } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"

import type { SubappInstallCandidate, SubappPackageManifest, SubappPackageSignature } from "@pi/shared-types"

import { SubappPackageError, SubappPackageStore } from "./package-store.ts"
import type { SubappPackageTrustStore } from "./package-trust.ts"

const sandboxExec = "/usr/bin/sandbox-exec"
const buildTimeoutMs = 60_000
const workerErrors = [
  "Subapp 源码目录不能是符号链接。",
  "Subapp 源码目录在构建时发生变化。",
  "Subapp 源码文件数量超过上限。",
  "Subapp 源码不允许符号链接。",
  "Subapp 源码路径越过源码目录。",
  "Subapp 源码不允许硬链接。",
  "Subapp 源码在构建时发生变化。",
  "Subapp 源码超过大小上限。",
  "Subapp 源码包含不支持的文件类型。",
  "本地应用源码必须包含 ui/index.html",
  "Service 源码须使用 service/index.ts；service/index.js 是构建产物",
  "声明工具、Service 方法或后台任务的应用必须包含 service/index.ts",
] as const

// file-read-metadata is needed for module resolution; file contents and directory listings
// remain restricted to the system runtime, pinned toolchain and this build's inputs.
const buildSandboxProfile = `
(version 1)
(allow default)
(deny file-read*)
(allow file-read-metadata)
(allow file-read*
  (literal "/") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/dev")
  (literal (param "WORKER")) (literal (param "WORKER_ARCHIVE")) (literal (param "ESBUILD"))
  (subpath (param "RUNTIME")) (subpath (param "DEPENDENCY"))
  (subpath (param "JOB")) (subpath (param "SOURCE")))
(deny file-write*)
(allow file-write* (subpath (param "JOB")) (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))
(deny process-exec)
(allow process-exec (literal (param "EXECUTABLE")) (literal (param "ESBUILD")))
(deny network*)
`

/** 源码快照与编译分别在只读白名单、禁网的独立子进程内完成。 */
export class SubappPackageBuilder {
  readonly #store: SubappPackageStore
  readonly #buildRoot: string
  readonly #worker: string
  readonly #sign: ((packageHash: string) => SubappPackageSignature) | undefined

  constructor(input: { dataRoot: string; worker?: string; sign?: (packageHash: string) => SubappPackageSignature; trust?: SubappPackageTrustStore }) {
    this.#store = new SubappPackageStore(input.dataRoot, { trust: input.trust })
    this.#buildRoot = path.join(path.resolve(input.dataRoot), "subapps", "build-jobs")
    this.#worker = input.worker ?? path.resolve(process.cwd(), "apps/desktop/build/subapp-build-worker.mjs")
    this.#sign = input.sign
  }

  async buildAndPublish(manifest: SubappPackageManifest | undefined, source: string, options: { sourceBoundary?: string; validateManifest?: (manifest: SubappPackageManifest) => void } = {}): Promise<{ packageHash: string; directory: string; trust: SubappInstallCandidate["trust"]; manifest: SubappPackageManifest }> {
    await mkdir(this.#buildRoot, { recursive: true, mode: 0o700 })
    const job = await realpath(await mkdtemp(path.join(this.#buildRoot, "job-")))
    try {
      const sourcePath = path.resolve(source)
      const root = await lstat(sourcePath)
      if (!root.isDirectory() || root.isSymbolicLink()) throw new SubappPackageError("Subapp 源码目录不能是符号链接。")
      const sourceRoot = await realpath(sourcePath)
      if (job.startsWith(`${sourceRoot}${path.sep}`)) throw new SubappPackageError("Subapp 构建目录不能位于源码目录内。")
      if (options.sourceBoundary !== undefined) {
        const relative = path.relative(path.resolve(options.sourceBoundary), sourceRoot)
        if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
          throw new SubappPackageError("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
      }
      const input = path.join(job, "input")
      const output = path.join(job, "output")
      await this.#runWorker(job, sourceRoot, ["snapshot", sourceRoot, input])
      const manifestFile = path.join(input, "manifest.json")
      const manifestStat = await lstat(manifestFile).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        throw error
      })
      let snapshotManifest: SubappPackageManifest | undefined
      if (manifestStat !== undefined) {
        if (!manifestStat.isFile() || manifestStat.size > 64 * 1024) throw new SubappPackageError("Subapp manifest 无效。")
        const content = await readFile(manifestFile, "utf8")
        try { snapshotManifest = JSON.parse(content) as SubappPackageManifest }
        catch { throw new SubappPackageError("Subapp manifest.json 不是有效的 JSON。") }
      }
      if (manifest !== undefined && snapshotManifest !== undefined && JSON.stringify(snapshotManifest) !== JSON.stringify(manifest))
        throw new SubappPackageError("Subapp manifest 在构建期间发生变化，请重试。")
      const effectiveManifest = manifest ?? snapshotManifest
      if (effectiveManifest === undefined) throw new SubappPackageError("无法读取 subapp manifest.json。")
      options.validateManifest?.(effectiveManifest)
      const mode = effectiveManifest.externalUi === undefined ? "local-ui" : "external-ui"
      const service = (effectiveManifest.extension?.tools.length ?? 0) > 0 || (effectiveManifest.service.methods?.length ?? 0) > 0 || effectiveManifest.capabilities.some(capability => capability.name === "jobs.manage") ? "service-required" : "service-optional"
      // 编译阶段不再允许读取原源码目录，确保 esbuild 只使用快照。
      await this.#runWorker(job, job, ["build", input, output, mode, service])
      const published = await this.#store.publish(effectiveManifest, output, this.#sign)
      return { ...published, manifest: effectiveManifest }
    } finally {
      await rm(job, { recursive: true, force: true })
    }
  }

  async #runWorker(job: string, source: string, args: readonly string[]): Promise<void> {
    if (process.platform !== "darwin") throw new SubappPackageError("当前平台无法提供所需的 Subapp 构建沙箱。")
    const worker = await realpath(this.#worker)
    const executable = await realpath(process.execPath)
    const vendor = path.join(path.dirname(worker), "vendor", "esbuild")
    const packagedVendor = vendor.replace(/\.asar\//, ".asar.unpacked/")
    const dependency = await realpath(packagedVendor).catch(async () => await realpath(path.dirname(createRequire(worker).resolve("esbuild/package.json"))))
    const requireEsbuild = createRequire(path.join(dependency, "package.json"))
    let binary: string
    try { binary = await realpath(path.join(dependency, "bin", "esbuild")) }
    catch { binary = requireEsbuild.resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`) }
    // electron-builder 把原生可执行文件从 asar 解包，Seatbelt 必须看到物理路径。
    binary = await realpath(binary.replace(/\.asar\//, ".asar.unpacked/"))
    const appMarker = `${path.sep}Contents${path.sep}MacOS${path.sep}`
    const appIndex = executable.indexOf(appMarker)
    const runtime = appIndex >= 0 && executable.slice(0, appIndex).endsWith(".app") ? executable.slice(0, appIndex) : executable
    const archive = worker.match(/^(.+?\.asar)(?:\/|$)/)?.[1] ?? worker
    const profile = path.join(job, "build-sandbox.sb")
    await writeFile(profile, buildSandboxProfile, { mode: 0o600 })
    const parameters = { WORKER: worker, WORKER_ARCHIVE: archive, ESBUILD: binary, RUNTIME: runtime, DEPENDENCY: dependency, JOB: job, SOURCE: source, EXECUTABLE: executable }
    const prefix = Object.entries(parameters).flatMap(([key, value]) => ["-D", `${key}=${value}`])
    const result = await new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolve, reject) => {
      const child = spawn(sandboxExec, [...prefix, "-f", profile, executable, worker, ...args], {
        cwd: job,
        stdio: ["ignore", "ignore", "pipe"],
        env: { PATH: process.env.PATH ?? "", ELECTRON_RUN_AS_NODE: "1", ESBUILD_BINARY_PATH: binary, SUBAPP_ESBUILD_MODULE: path.join(dependency, "lib", "main.js"), TMPDIR: job },
      })
      let stderr = ""
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, buildTimeoutMs)
      child.stderr.on("data", chunk => { stderr = `${stderr}${String(chunk)}`.slice(-8_192) })
      child.once("error", error => { clearTimeout(timer); reject(error) })
      child.once("close", code => { clearTimeout(timer); resolve({ code, stderr, timedOut }) })
    }).catch(() => { throw new SubappPackageError("无法启动隔离构建 worker，请检查本机构建环境。") })
    if (result.timedOut) throw new SubappPackageError("隔离构建超过时间上限。")
    if (result.code !== 0) throw new SubappPackageError(formatWorkerFailure(result.stderr))
  }
}

/** stderr 可能包含绝对路径、源码和编译器回显的敏感值，不能原样返回 Agent。 */
const formatWorkerFailure = (stderr: string): string => {
  const lines = stderr.split(/\r?\n/)
  const known = workerErrors.find(message => lines.some(line => line.trim() === `Error: ${message}`))
  if (known !== undefined) return `隔离构建失败：${known}`
  const locations = new Set<string>()
  for (const line of lines) {
    const match = /^[ \t]*input\/([^\r\n:]+):(\d{1,7}):(\d{1,7}):/.exec(line)
    if (match === null) continue
    const filename = match[1]!
    if (filename.length > 240 || [...filename].some(char => char === "\\" || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || filename.split("/").some(part => part === "" || part === "." || part === "..")) continue
    locations.add(`${filename}:${match[2]}:${Number(match[3]) + 1}`)
    if (locations.size >= 5) break
  }
  return locations.size === 0
    ? "隔离构建失败，请检查源码和本机构建环境。"
    : `隔离构建失败，请检查源码位置：${[...locations].join("、")}。`
}
