import { spawn } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"

import type { SubappInstallCandidate, SubappPackageManifest, SubappPackageSignature } from "@pi/shared-types"

import { assertSubappBundle, SubappPackageError, SubappPackageStore, validateSubappPackageManifest } from "./package-store.ts"
import type { SubappPackageTrustStore } from "./package-trust.ts"

const sandboxExec = "/usr/bin/sandbox-exec"
const buildTimeoutMs = 60_000
export type SubappBuildStage = "source" | "manifest" | "build" | "bundle" | "publish" | "runtime"

export class SubappBuildError extends SubappPackageError {
  constructor(readonly stage: SubappBuildStage, message: string) { super(message); this.name = "SubappBuildError" }
}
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
  "Subapp 源码目录层级超过上限。",
  "无法读取 Subapp 源码。",
  "无法创建 Subapp 源码快照。",
  "Service 依赖必须位于源码快照内。",
  "Service 构建产物无效。",
  "Subapp 构建产物超过大小上限。",
  "本地应用源码必须包含 ui/index.html",
  "Service 源码须使用 service/index.ts；service/index.js 是构建产物",
  "声明工具、Service 方法或后台任务的应用必须包含 service/index.ts",
  "UI 源码入口不唯一。",
  "UI 入口必须使用 script 标签加载 ./app.js。",
  "UI 构建产物与已有文件冲突。",
  "UI 依赖必须位于源码快照或宿主框架目录内。",
  "UI 构建产物无效。",
  "UI 引入 CSS 时必须在 index.html 加载 ./app.css。",
  "缺少 Subapp UI 构建依赖，请重新构建应用。",
] as const

// The runtime needs to inspect ancestors of allowed paths, but not unrelated files.
const buildSandboxProfile = (ancestorKeys: readonly string[]): string => `
(version 1)
(allow default)
(deny file-read*)
(allow file-read-metadata ${ancestorKeys.map(key => `(literal (param "${key}"))`).join(" ")} (literal "/System") (literal "/usr") (literal "/dev"))
(allow file-read*
  (literal "/") (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")
  (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
  (literal (param "WORKER")) (literal (param "WORKER_ARCHIVE")) (literal (param "ESBUILD")) (literal (param "SNAPSHOT"))
  (subpath (param "RUNTIME")) (subpath (param "DEPENDENCY")) (subpath (param "FRAMEWORK"))
  (subpath (param "JOB")) (subpath (param "SOURCE")))
(deny file-write*)
(allow file-write* (subpath (param "JOB")) (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))
(deny process-exec)
(allow process-exec (literal (param "EXECUTABLE")) (literal (param "ESBUILD")) (literal (param "SNAPSHOT")))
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
    return await this.#build(manifest, source, options, async (effectiveManifest, output) => {
      const published = await this.#store.publish(effectiveManifest, output, this.#sign)
      return { ...published, manifest: effectiveManifest }
    })
  }

  async inspect(manifest: SubappPackageManifest | undefined, source: string, options: { sourceBoundary?: string; validateManifest?: (manifest: SubappPackageManifest) => void } = {}): Promise<SubappPackageManifest> {
    return await this.#build(manifest, source, options, async effectiveManifest => effectiveManifest)
  }

  /** 临时构建产物只在回调期间存在；运行诊断不能发布或安装它。 */
  async inspectRuntime<T>(source: string, options: { sourceBoundary?: string; validateManifest?: (manifest: SubappPackageManifest) => void }, inspect: (manifest: SubappPackageManifest, output: string) => Promise<T>): Promise<T> {
    return await this.#build(undefined, source, options, inspect, "runtime")
  }

  async #build<T>(manifest: SubappPackageManifest | undefined, source: string, options: { sourceBoundary?: string; validateManifest?: (manifest: SubappPackageManifest) => void }, finish: (manifest: SubappPackageManifest, output: string) => Promise<T>, finishStage: "publish" | "runtime" = "publish"): Promise<T> {
    await mkdir(this.#buildRoot, { recursive: true, mode: 0o700 })
    const job = await realpath(await mkdtemp(path.join(this.#buildRoot, "job-")))
    let stage: SubappBuildStage = "source"
    try {
      const sourcePath = path.resolve(source)
      const root = await lstat(sourcePath, { bigint: true })
      if (!root.isDirectory() || root.isSymbolicLink()) throw new SubappPackageError("Subapp 源码目录不能是符号链接。")
      const sourceRoot = await realpath(sourcePath)
      const resolvedRoot = await lstat(sourceRoot, { bigint: true })
      if (!resolvedRoot.isDirectory() || root.dev !== resolvedRoot.dev || root.ino !== resolvedRoot.ino) throw new SubappPackageError("Subapp 源码目录在构建时发生变化。")
      if (job.startsWith(`${sourceRoot}${path.sep}`)) throw new SubappPackageError("Subapp 构建目录不能位于源码目录内。")
      if (options.sourceBoundary !== undefined) {
        const relative = path.relative(path.resolve(options.sourceBoundary), sourceRoot)
        if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
          throw new SubappPackageError("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
      }
      const input = path.join(job, "input")
      const output = path.join(job, "output")
      await this.#runWorker(job, sourceRoot, ["snapshot", sourceRoot, input, String(root.dev), String(root.ino)])
      stage = "manifest"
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
      validateSubappPackageManifest(effectiveManifest)
      options.validateManifest?.(effectiveManifest)
      const mode = effectiveManifest.externalUi === undefined ? "local-ui" : "external-ui"
      const service = (effectiveManifest.extension?.tools.length ?? 0) > 0 || (effectiveManifest.service.methods?.length ?? 0) > 0 || effectiveManifest.capabilities.some(capability => capability.name === "jobs.manage") ? "service-required" : "service-optional"
      // 编译阶段不再允许读取原源码目录，确保 esbuild 只使用快照。
      stage = "build"
      await this.#runWorker(job, job, ["build", input, output, mode, service])
      stage = "bundle"
      await assertSubappBundle(output)
      stage = finishStage
      return await finish(effectiveManifest, output)
    } catch (error) {
      if (error instanceof SubappBuildError) throw error
      throw new SubappBuildError(stage, error instanceof SubappPackageError ? error.message : "无法读取源码或完成构建，请检查源码路径及本机构建环境。")
    } finally {
      await rm(job, { recursive: true, force: true })
    }
  }

  async #runWorker(job: string, source: string, args: readonly string[]): Promise<void> {
    if (process.platform !== "darwin") throw new SubappPackageError("当前平台无法提供所需的 Subapp 构建沙箱。")
    const worker = await realpath(this.#worker)
    const frameworkPath = path.join(path.dirname(worker), "vendor", "frameworks").replace(/\.asar\//, ".asar.unpacked/")
    const frameworks = await realpath(frameworkPath).catch(async error => {
      if (worker !== path.resolve(process.cwd(), "apps/desktop/build/subapp-build-worker.mjs")) throw error
      return await realpath(path.resolve(process.cwd(), "apps/desktop/dist/build/vendor/frameworks"))
    }).catch(() => undefined)
    const helperPath = path.join(path.dirname(worker), "subapp-snapshot").replace(/\.asar\//, ".asar.unpacked/")
    const snapshot = await realpath(helperPath).catch(async error => {
      // Only the repository's source worker may use the development build output.
      if (worker !== path.resolve(process.cwd(), "apps/desktop/build/subapp-build-worker.mjs")) throw error
      return await realpath(path.resolve(process.cwd(), "apps/desktop/dist/build/subapp-snapshot"))
    }).catch(() => {
      throw new SubappPackageError("缺少 Subapp 安全快照程序，请重新构建应用。")
    })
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
    const parameters: Record<string, string> = { WORKER: worker, WORKER_ARCHIVE: archive, ESBUILD: binary, SNAPSHOT: snapshot, RUNTIME: runtime, DEPENDENCY: dependency, FRAMEWORK: frameworks ?? job, JOB: job, SOURCE: source, EXECUTABLE: executable }
    const ancestors = new Set<string>()
    for (const value of Object.values(parameters)) {
      let current = path.dirname(value)
      while (!ancestors.has(current)) {
        ancestors.add(current)
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
      }
    }
    const ancestorKeys = [...ancestors].map((ancestor, index) => {
      const key = `ANCESTOR_${index}`
      parameters[key] = ancestor
      return key
    })
    const profile = path.join(job, "build-sandbox.sb")
    await writeFile(profile, buildSandboxProfile(ancestorKeys), { mode: 0o600 })
    const prefix = Object.entries(parameters).flatMap(([key, value]) => ["-D", `${key}=${value}`])
    const result = await new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolve, reject) => {
      const command = args[0] === "snapshot" ? [snapshot, ...args.slice(1)] : [executable, worker, ...args, frameworks ?? ""]
      const child = spawn(sandboxExec, [...prefix, "-f", profile, ...command], {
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
  const categories: Readonly<Record<string, string>> = {
    "unresolved-import": "无法解析依赖；检查导入路径、源码快照和宿主支持的框架。",
    syntax: "源码语法或 JSX 配置无效；检查代码和文件扩展名。",
    compiler: "源码编译失败；检查导入、语法及构建限制。",
  }
  const category = lines.map(line => /^SUBAPP_COMPILER_FAILURE:(unresolved-import|syntax|compiler)$/.exec(line)?.[1]).find(value => value !== undefined)
  const locations = new Set<string>()
  for (const line of lines) {
    const match = /^[ \t]*input\/([^\r\n:]+):(\d{1,7}):(\d{1,7}):/.exec(line)
    if (match === null) continue
    const filename = match[1]!
    if (filename.length > 240 || [...filename].some(char => { const code = char.codePointAt(0)!; return char === "\\" || code < 32 || (code >= 127 && code <= 159) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) }) || filename.split("/").some(part => part === "" || part === "." || part === "..")) continue
    locations.add(`${filename}:${match[2]}:${Number(match[3]) + 1}`)
    if (locations.size >= 5) break
  }
  const reason = category === undefined ? "请检查源码和本机构建环境。" : categories[category]!
  return `隔离构建失败：${reason}${locations.size === 0 ? "" : ` 源码位置：${[...locations].join("、")}。`}`
}
