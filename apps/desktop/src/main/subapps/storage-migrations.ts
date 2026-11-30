import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"

/** Host 只保存并推进 installation 自己的 schema marker；迁移执行器不得接收真实跨 namespace 路径。 */
export class SubappStorageMigrations {
  readonly #root: string
  constructor(dataRoot: string) { this.#root = path.join(path.resolve(dataRoot), "subapps", "installations") }

  async version(installationId: string): Promise<number> {
    return await readFile(this.#file(installationId), "utf8").then(value => JSON.parse(value).version as number).catch(error => ((error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : Promise.reject(error)))
  }

  async migrate(input: { installationId: string; targetVersion: number; run: (context: { installationId: string; fromVersion: number; toVersion: number }) => Promise<void> }): Promise<void> {
    if (!Number.isInteger(input.targetVersion) || input.targetVersion < 1) throw new Error("storage migration targetVersion 无效。")
    const fromVersion = await this.version(input.installationId)
    if (input.targetVersion < fromVersion) throw new Error("storage schema 不允许降级；应使用 package rollback 与兼容 schema。")
    if (input.targetVersion === fromVersion) return
    await input.run({ installationId: input.installationId, fromVersion, toVersion: input.targetVersion })
    const target = this.#file(input.installationId)
    await mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify({ version: input.targetVersion }))
    await rename(temporary, target)
  }

  #file(installationId: string): string { return path.join(this.#root, installationId, "storage-schema.json") }
}
