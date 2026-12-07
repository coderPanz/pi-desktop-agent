import type { SubappStorageMigration } from "@pi/shared-types"

const name = /^[a-z][a-z0-9_]{0,63}$/
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const kvKey = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\u0000")
const boundedBase64 = (value: unknown, allowEmpty: boolean): value is string => {
  if (typeof value !== "string" || value.length > 5464 || (!allowEmpty && value.length === 0)) return false
  const bytes = Buffer.from(value, "base64")
  return bytes.length <= 4096 && bytes.toString("base64") === value
}

/** 仅支持由 Host 执行的有限、声明式数据变更，不接受 SQL 或应用脚本。 */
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
      if (!object(operation)) throw new Error("数据迁移操作无效。")
      const type = operation.type
      const required = type === "renameField" ? ["type", "collection", "from", "to"] : type === "removeField" ? ["type", "collection", "field"] : type === "setDefault" ? ["type", "collection", "field", "value"] : type === "renameKvKey" ? ["type", "from", "to"] : type === "removeKvKey" ? ["type", "key"] : type === "setKvDefault" ? ["type", "key", "value"] : type === "renameBlobJsonField" ? ["type", "collection", "blobField", "from", "to"] : type === "removeBlobJsonField" ? ["type", "collection", "blobField", "field"] : type === "setBlobJsonDefault" ? ["type", "collection", "blobField", "field", "value"] : type === "spliceBlobBytes" ? ["type", "collection", "blobField", "offset", "expectedBase64", "replacementBase64"] : []
      const kvOperation = type === "renameKvKey" || type === "removeKvKey" || type === "setKvDefault"
      const allowed = kvOperation ? [...required, "scope"] : required
      if (required.length === 0 || Object.keys(operation).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(operation, key))) throw new Error("数据迁移操作无效。")
      if (kvOperation && Object.hasOwn(operation, "scope") && operation.scope !== "installation" && operation.scope !== "workspace" && operation.scope !== "conversation") throw new Error("KV 迁移 scope 无效。")
      if (type === "renameKvKey") {
        if (!kvKey(operation.from) || !kvKey(operation.to) || operation.from === operation.to) throw new Error("KV 迁移键无效。")
      } else if (type === "removeKvKey" || type === "setKvDefault") {
        if (!kvKey(operation.key)) throw new Error("KV 迁移键无效。")
      } else {
        if (typeof operation.collection !== "string" || !name.test(operation.collection)) throw new Error("数据迁移集合无效。")
        if ((type === "renameBlobJsonField" || type === "removeBlobJsonField" || type === "setBlobJsonDefault" || type === "spliceBlobBytes") && (typeof operation.blobField !== "string" || !name.test(operation.blobField))) throw new Error("Blob 迁移引用字段无效。")
        if (type === "renameField" || type === "renameBlobJsonField") {
          if (typeof operation.from !== "string" || typeof operation.to !== "string" || !name.test(operation.from) || !name.test(operation.to) || operation.from === operation.to) throw new Error("数据迁移字段名无效。")
        } else if (type === "spliceBlobBytes") {
          if (!Number.isSafeInteger(operation.offset) || (operation.offset as number) < 0 || (operation.offset as number) > 10 * 1024 * 1024 || !boundedBase64(operation.expectedBase64, false) || !boundedBase64(operation.replacementBase64, true)) throw new Error("二进制 Blob 迁移偏移或字节内容无效。")
        } else if (typeof operation.field !== "string" || !name.test(operation.field)) throw new Error("数据迁移字段名无效。")
      }
      if (type === "setDefault" || type === "setKvDefault" || type === "setBlobJsonDefault") {
        const item = operation.value
        if (item !== null && typeof item !== "boolean" && typeof item !== "string" && (typeof item !== "number" || !Number.isFinite(item))) throw new Error("数据迁移默认值必须是 JSON 标量。")
        if (typeof item === "string" && Buffer.byteLength(item, "utf8") > 4096) throw new Error("数据迁移默认值过长。")
      }
    }
  }
}

export const migrationCapabilities = (steps: readonly SubappStorageMigration[]): ReadonlySet<"storage.kv" | "storage.records" | "storage.blobs"> => {
  const capabilities = new Set<"storage.kv" | "storage.records" | "storage.blobs">()
  for (const step of steps) for (const operation of step.operations) {
    capabilities.add(operation.type === "renameKvKey" || operation.type === "removeKvKey" || operation.type === "setKvDefault" ? "storage.kv" : "storage.records")
    if (operation.type === "renameBlobJsonField" || operation.type === "removeBlobJsonField" || operation.type === "setBlobJsonDefault" || operation.type === "spliceBlobBytes") capabilities.add("storage.blobs")
  }
  return capabilities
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
