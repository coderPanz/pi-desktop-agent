import type { SubappRecordModel } from "@pi/shared-types"

import { validateJsonSchema } from "./service-schema.ts"

const name = /^[a-z][a-z0-9_]{0,63}$/
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** 仅接受静态 JSON Schema 子集和到记录键的引用，避免执行应用代码或拼接任意 SQL。 */
export function validateRecordModels(value: unknown): asserts value is readonly SubappRecordModel[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) throw new Error("recordModels 必须包含 1 至 32 个模型。")
  const collections = new Set<string>()
  for (const model of value as unknown[]) {
    if (!object(model) || Object.keys(model).some(key => !["collection", "schema", "keyField", "indexes", "references"].includes(key)) || typeof model.collection !== "string" || !name.test(model.collection) || collections.has(model.collection)) throw new Error("recordModels 集合名称无效或重复。")
    validateJsonSchema(model.schema)
    if (!object(model.schema) || model.schema.type !== "object") throw new Error("记录模型 schema 必须是 object。")
    collections.add(model.collection)
  }
  const indexFields = new Set<string>()
  for (const model of value as SubappRecordModel[]) {
    const properties = model.schema["properties"] as Record<string, unknown> | undefined
    if (model.keyField !== undefined) {
      const field = properties?.[model.keyField]
      if (typeof model.keyField !== "string" || !name.test(model.keyField) || !object(field) || field.type !== "string" || !Array.isArray(model.schema["required"]) || !model.schema["required"].includes(model.keyField)) throw new Error("keyField 必须是必填的 string 字段。")
    }
    if (model.indexes !== undefined) {
      if (!Array.isArray(model.indexes) || model.indexes.length > 8 || new Set(model.indexes).size !== model.indexes.length) throw new Error("记录索引声明无效。")
      for (const index of model.indexes) {
        const field = properties?.[index]
        if (typeof index !== "string" || !name.test(index) || !object(field) || !["string", "number", "integer", "boolean", "null"].includes(String(field.type))) throw new Error("记录索引只能用于已声明的标量字段。")
        indexFields.add(index)
      }
    }
    if (model.references === undefined) continue
    if (!Array.isArray(model.references) || model.references.length > 16) throw new Error("记录模型 references 无效。")
    const fields = new Set<string>()
    for (const reference of model.references) {
      if (!object(reference) || Object.keys(reference).some(key => !["field", "collection"].includes(key)) || typeof reference.field !== "string" || !name.test(reference.field) || fields.has(reference.field) || typeof reference.collection !== "string" || !collections.has(reference.collection)) throw new Error("记录模型引用无效。")
      const field = properties?.[reference.field]
      if (!object(field) || field.type !== "string") throw new Error("记录模型引用字段必须声明为 string。")
      fields.add(reference.field)
    }
  }
  if (indexFields.size > 16) throw new Error("每个应用最多声明 16 个不同的索引字段。")
}
