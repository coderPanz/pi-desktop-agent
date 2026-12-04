import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"

/** Host 只保存并推进 installation 自己的 schema marker；迁移执行器不得接收真实跨 namespace 路径。 */
export class SubappStorageMigrations {
  readonly #root: string
  readonly #mutations = new Map<string, Promise<void>>()
  constructor(dataRoot: string) { this.#root = path.join(path.resolve(dataRoot), "subapps", "installations") }

  async version(installationId: string): Promise<number> {
    const file = this.#file(installationId)
    const content = await readFile(file, "utf8").catch(error => ((error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : Promise.reject(error)))
    if (content === undefined) return 0
    let marker: unknown
    try { marker = JSON.parse(content) as unknown }
    catch { throw new Error("Subapp storage schema marker 无效。") }
    if (typeof marker !== "object" || marker === null || Array.isArray(marker)) throw new Error("Subapp storage schema marker 无效。")
    const version = (marker as { version?: unknown }).version
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) throw new Error("Subapp storage schema marker 无效。")
    return version
  }

  async migrate(input: { installationId: string; targetVersion: number; run: (context: { installationId: string; fromVersion: number; toVersion: number }) => Promise<void> }): Promise<void> {
    if (!Number.isSafeInteger(input.targetVersion) || input.targetVersion < 1) throw new Error("storage migration targetVersion 无效。")
    const target = this.#file(input.installationId)
    const previous = this.#mutations.get(input.installationId) ?? Promise.resolve()
    const operation = previous.then(async () => {
      const fromVersion = await this.version(input.installationId)
      if (input.targetVersion < fromVersion) throw new Error("storage schema 不允许降级；应使用 package rollback 与兼容 schema。")
      if (input.targetVersion === fromVersion) return
      await input.run({ installationId: input.installationId, fromVersion, toVersion: input.targetVersion })
      await mkdir(path.dirname(target), { recursive: true })
      const temporary = `${target}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify({ version: input.targetVersion }))
        await rename(temporary, target)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
    })
    const settled = operation.then(() => {}, () => {})
    this.#mutations.set(input.installationId, settled)
    try { await operation } finally { if (this.#mutations.get(input.installationId) === settled) this.#mutations.delete(input.installationId) }
  }

  #file(installationId: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(installationId)) throw new Error("Subapp installationId 无效。")
    return path.join(this.#root, installationId, "storage-schema.json")
  }
}
