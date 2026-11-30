import { readFile } from "node:fs/promises"
import path from "node:path"

export type SubappDiagnosticKind = "sdk" | "jobs"
export type SubappDiagnosticEvent = { at: number; installationId: string; [key: string]: unknown }

/** 只读取 Host 已脱敏审计日志；不提供 package 数据、Blob、请求 body 或 Secret 查询能力。 */
export class SubappDiagnostics {
  readonly #root: string
  constructor(dataRoot: string) { this.#root = path.join(path.resolve(dataRoot), "subapps", "audit") }

  async list(input: { kind: SubappDiagnosticKind; installationId?: string; limit?: number }): Promise<readonly SubappDiagnosticEvent[]> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
    const file = path.join(this.#root, `${input.kind}.jsonl`)
    const lines = await readFile(file, "utf8").then(value => value.trim().split("\n").filter(Boolean)).catch(error => ((error as NodeJS.ErrnoException).code === "ENOENT" ? [] : Promise.reject(error)))
    const values = lines.flatMap(line => { try { const value = JSON.parse(line) as SubappDiagnosticEvent; return typeof value.at === "number" && typeof value.installationId === "string" ? [value] : [] } catch { return [] } })
    return values.filter(value => input.installationId === undefined || value.installationId === input.installationId).slice(-limit).reverse()
  }
}
