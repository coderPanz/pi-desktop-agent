import { spawn } from "node:child_process"
import { constants } from "node:fs"
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { prepareSandbox } from "@pi/core"
import type { SubappInstallCandidate, SubappPackageManifest, SubappPackageSignature } from "@pi/shared-types"

import { SubappPackageError, SubappPackageStore } from "./package-store.ts"
import type { SubappPackageTrustStore } from "./package-trust.ts"

/**
 * Host 只负责准备一次性 job 目录与发布不可变 artifact；所有 TS 编译都在禁网 Seatbelt 子进程。
 * Sandbox 不可用或 worker 非零退出均失败关闭，绝不回退为主进程 esbuild。
 */
export class SubappPackageBuilder {
  readonly #store: SubappPackageStore
  readonly #worker: string
  readonly #sign: ((packageHash: string) => SubappPackageSignature) | undefined

  constructor(input: { dataRoot: string; worker?: string; sign?: (packageHash: string) => SubappPackageSignature; trust?: SubappPackageTrustStore }) {
    this.#store = new SubappPackageStore(input.dataRoot, { trust: input.trust })
    this.#worker = input.worker ?? path.resolve(process.cwd(), "apps/desktop/build/subapp-build-worker.mjs")
    this.#sign = input.sign
  }

  async buildAndPublish(manifest: SubappPackageManifest, source: string): Promise<{ packageHash: string; directory: string; trust: SubappInstallCandidate["trust"] }> {
    const job = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-build-"))
    try {
      const input = path.join(job, "input")
      const output = path.join(job, "output")
      await snapshotSource(path.resolve(source), input)
      const snapshotManifest = await readFile(path.join(input, "manifest.json"), "utf8").catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        throw error
      })
      if (snapshotManifest !== undefined && JSON.stringify(JSON.parse(snapshotManifest)) !== JSON.stringify(manifest))
        throw new SubappPackageError("Subapp manifest 在构建期间发生变化，请重试。")
      await this.#runWorker(job, input, output, manifest)
      // hash 仅在 Package Store 内计算；签名回调只得到 digest，不能修改 manifest / bundle。
      return await this.#store.publish(manifest, output, this.#sign)
    } finally {
      await rm(job, { recursive: true, force: true })
    }
  }

  async #runWorker(job: string, input: string, output: string, manifest: SubappPackageManifest): Promise<void> {
    const sandbox = prepareSandbox({ workspace: job, network: "deny" })
    try {
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const options = [manifest.externalUi === undefined ? "local-ui" : "external-ui", (manifest.extension?.tools.length ?? 0) > 0 ? "service-required" : "service-optional"]
        const child = spawn(sandbox.prefix[0]!, [...sandbox.prefix.slice(1), process.execPath, this.#worker, input, output, ...options], {
          stdio: ["ignore", "ignore", "pipe"],
          // Electron 主进程中的 process.execPath 指向 Electron binary；显式切到 Node worker 模式。
          env: { PATH: process.env.PATH ?? "", ELECTRON_RUN_AS_NODE: "1" },
        })
        let stderr = ""
        child.stderr.on("data", chunk => { stderr = `${stderr}${String(chunk)}`.slice(-8_192) })
        child.once("error", reject)
        child.once("close", code => resolve({ code, stderr }))
      })
      if (result.code !== 0) throw new SubappPackageError(`隔离构建 worker 失败：${result.stderr || `exit ${result.code ?? "unknown"}`}`)
    } finally {
      sandbox.dispose()
    }
  }
}

/** 复制普通文件而非解析链接；快照中的输入不再与工作区共享可变文件。 */
const snapshotSource = async (source: string, target: string): Promise<void> => {
  const root = await lstat(source)
  if (!root.isDirectory() || root.isSymbolicLink()) throw new SubappPackageError("Subapp 源码目录不能是符号链接。")
  const sourceRoot = await realpath(source)
  let bytes = 0
  let entries = 0
  const walk = async (directory: string, destination: string): Promise<void> => {
    await mkdir(destination)
    for (const name of await readdir(directory)) {
      if (++entries > 10_000) throw new SubappPackageError("Subapp 源码文件数量超过上限。")
      const filename = path.join(directory, name)
      const stat = await lstat(filename)
      if (stat.isSymbolicLink()) throw new SubappPackageError("Subapp 源码不允许符号链接。")
      const actual = await realpath(filename)
      if (!actual.startsWith(`${sourceRoot}${path.sep}`)) throw new SubappPackageError("Subapp 源码路径越过源码目录。")
      if (stat.isDirectory()) await walk(filename, path.join(destination, name))
      else if (stat.isFile()) {
        if (stat.nlink !== 1) throw new SubappPackageError("Subapp 源码不允许硬链接。")
        const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const opened = await file.stat()
          if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || await realpath(filename) !== actual)
            throw new SubappPackageError("Subapp 源码在构建时发生变化。")
          bytes += opened.size
          if (bytes > 20 * 1024 * 1024) throw new SubappPackageError("Subapp 源码超过大小上限。")
          const contents = Buffer.alloc(opened.size + 1)
          let offset = 0
          while (offset < contents.length) {
            const { bytesRead } = await file.read(contents, offset, contents.length - offset, offset)
            if (bytesRead === 0) break
            offset += bytesRead
          }
          if (offset !== opened.size) throw new SubappPackageError("Subapp 源码在构建时发生变化。")
          await writeFile(path.join(destination, name), contents.subarray(0, offset), { flag: "wx" })
        } finally { await file.close() }
      } else throw new SubappPackageError("Subapp 源码包含不支持的文件类型。")
    }
  }
  await walk(source, target)
}
