import type { SubappStorageMigration } from "@pi/shared-types"

const name = /^[a-z][a-z0-9_]{0,63}$/
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** 仅支持由 Host 执行的有限、声明式记录变更，不接受 SQL 或应用脚本。 */
export function validateMigrationPlan(value: unknown, targetVersion: number): asserts value is readonly SubappStorageMigration[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) throw new Error("storageMigrations 必须包含 1 至 32 个步骤。")
  const versions = new Set<number>()
  let operationCount = 0
  for (const step of value as unknown[]) {
    if (!object(step) || Object.keys(step).some(key => !["from", "to", "operations"].includes(key)) || !Number.isSafeInteger(step.from) || !Number.isSafeInteger(step.to) || (step.from as number) < 0 || (step.to as number) !== (step.from as number) + 1 || (step.to as number) > targetVersion || versions.has(step.from as number)) throw new Error("storageMigrations 版本无效或重复。")
    versions.add(step.from as number)
    if (!Array.isArray(step.operations)) throw new Error("storageMigrations 操作必须是数组。")
    operationCount += step.operations.length
    if (operationCount > 100) throw new Error("storageMigrations 最多包含 100 个操作。")
    for (const operation of step.operations as unknown[]) {
      if (!object(operation) || typeof operation.collection !== "string" || !name.test(operation.collection)) throw new Error("数据迁移集合无效。")
      const type = operation.type
      const allowed = type === "renameField" ? ["type", "collection", "from", "to"] : type === "removeField" ? ["type", "collection", "field"] : type === "setDefault" ? ["type", "collection", "field", "value"] : []
      if (allowed.length === 0 || Object.keys(operation).some(key => !allowed.includes(key)) || allowed.some(key => !Object.hasOwn(operation, key))) throw new Error("数据迁移操作无效。")
      if (type === "renameField") {
        if (typeof operation.from !== "string" || typeof operation.to !== "string" || !name.test(operation.from) || !name.test(operation.to) || operation.from === operation.to) throw new Error("数据迁移字段名无效。")
      } else if (typeof operation.field !== "string" || !name.test(operation.field)) throw new Error("数据迁移字段名无效。")
      if (type === "setDefault") {
        const item = operation.value
        if (item !== null && typeof item !== "boolean" && typeof item !== "string" && (typeof item !== "number" || !Number.isFinite(item))) throw new Error("数据迁移默认值必须是 JSON 标量。")
        if (typeof item === "string" && Buffer.byteLength(item, "utf8") > 4096) throw new Error("数据迁移默认值过长。")
      }
    }
  }
}

export const migrationSteps = (steps: readonly SubappStorageMigration[], from: number, to: number): readonly SubappStorageMigration[] => {
  const selected: SubappStorageMigration[] = []
  for (let version = from; version < to; version += 1) {
    const step = steps.find(item => item.from === version && item.to === version + 1)
    if (step === undefined) throw new Error(`缺少从 schema ${version} 到 ${version + 1} 的迁移。`)
    selected.push(step)
    if (selected.length > 32) throw new Error("数据迁移版本跨度过大。")
  }
  return selected
}
