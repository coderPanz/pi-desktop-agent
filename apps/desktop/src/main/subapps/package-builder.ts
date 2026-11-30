import { spawn } from "node:child_process"
import { cp, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { prepareSandbox } from "@pi/core"
import type { SubappPackageManifest, SubappPackageSignature } from "@pi/shared-types"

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

  async buildAndPublish(manifest: SubappPackageManifest, source: string): Promise<{ packageHash: string; directory: string; trust: { status: "unsigned" | "trusted"; publisherKeyId?: string } }> {
    const job = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-build-"))
    try {
      const input = path.join(job, "input")
      const output = path.join(job, "output")
      await cp(path.resolve(source), input, { recursive: true, dereference: true, errorOnExist: true })
      await this.#runWorker(job, input, output)
      // hash 仅在 Package Store 内计算；签名回调只得到 digest，不能修改 manifest / bundle。
      return await this.#store.publish(manifest, output, this.#sign)
    } finally {
      await rm(job, { recursive: true, force: true })
    }
  }

  async #runWorker(job: string, input: string, output: string): Promise<void> {
    const sandbox = prepareSandbox({ workspace: job, network: "deny" })
    try {
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(sandbox.prefix[0]!, [...sandbox.prefix.slice(1), process.execPath, this.#worker, input, output], {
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
