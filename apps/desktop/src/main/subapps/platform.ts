import { readFile } from "node:fs/promises"
import path from "node:path"

import type { BrowserWindow } from "electron"
import type { SubappInstallation } from "@pi/shared-types"

import { ElectronSubappRuntimeFactory, installSubappProtocol } from "./electron-runtime-adapter.ts"
import { SubappInstallationStore } from "./installation-store.ts"
import { SubappPackageError } from "./package-store.ts"
import { SubappRuntimeManager } from "./runtime-manager.ts"

/** M1 主进程装配：package 引用校验 → installation lifecycle → sandboxed runtime。 */
export class SubappPlatform {
  readonly installations: SubappInstallationStore
  readonly runtimes: SubappRuntimeManager

  private constructor(input: { installations: SubappInstallationStore; runtimes: SubappRuntimeManager }) {
    this.installations = input.installations
    this.runtimes = input.runtimes
  }

  static async open(input: { dataRoot: string; host: BrowserWindow; preload: string }): Promise<SubappPlatform> {
    installSubappProtocol()
    const installations = new SubappInstallationStore(input.dataRoot)
    const runtimes = new SubappRuntimeManager({
      installations,
      factory: new ElectronSubappRuntimeFactory({
        host: input.host,
        preload: input.preload,
        resolvePackage: async installation => await resolvePackage(input.dataRoot, installation),
      }),
    })
    return new SubappPlatform({ installations, runtimes })
  }

  /** 应用重启后只恢复此前 ready 的 installation；缺 package 或启动失败保持 failed，不回退到主进程执行。 */
  async restore(): Promise<void> {
    const installations = await this.installations.list()
    for (const installation of installations) {
      if (installation.state !== "ready") continue
      await this.installations.transition(installation.installationId, "disabled")
      await this.runtimes.start(installation.installationId)
    }
  }

  async close(): Promise<void> {
    await this.runtimes.stopAll()
  }
}

const resolvePackage = async (dataRoot: string, installation: SubappInstallation): Promise<string> => {
  const root = path.join(path.resolve(dataRoot), "subapps", "packages", installation.packageId, "versions", installation.packageVersion)
  const hash = await readFile(path.join(root, ".package-hash"), "utf8").then(value => value.trim()).catch(() => undefined)
  if (hash === undefined || hash !== installation.packageHash)
    throw new SubappPackageError("installation 引用的不可变 package 不存在或内容 hash 不匹配。")
  return root
}
