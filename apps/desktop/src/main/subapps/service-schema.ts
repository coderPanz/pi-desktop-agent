import type { SubappCapabilityName, SubappServiceMethod } from "@pi/shared-types"

const methodName = /^[a-z][a-z0-9_]{0,63}$/
const maxDepth = 16
const maxBytes = 64 * 1024
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const scalar = (value: unknown): boolean => value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))

/** 首版只接受不含引用、正则或自定义执行逻辑的 JSON Schema 子集。 */
export const validateServiceMethods = (methods: readonly SubappServiceMethod[], capabilities: readonly SubappCapabilityName[]): void => {
  if (!Array.isArray(methods) || methods.length > 32) throw new Error("Service 方法声明数量无效。")
  const names = new Set<string>()
  for (const method of methods) {
    if (!isObject(method) || typeof method.name !== "string" || !methodName.test(method.name) || names.has(method.name)) throw new Error("Service 方法名称无效或重复。")
    if (!Array.isArray(method.allowedCallers) || method.allowedCallers.length !== 1 || method.allowedCallers[0] !== "ui") throw new Error("Service 方法仅支持声明 UI 调用来源。")
    if (!Array.isArray(method.requiredCapabilities) || new Set(method.requiredCapabilities).size !== method.requiredCapabilities.length || method.requiredCapabilities.some(capability => capability !== "network.fetch" && capability !== "network.directFetch" && !capabilities.includes(capability))) throw new Error("Service 方法能力必须在 manifest 中声明。")
    assertSchema(method.inputSchema, 0)
    assertSchema(method.outputSchema, 0)
    names.add(method.name)
  }
}

const assertSchema = (schema: unknown, depth: number): void => {
  if (!isObject(schema) || depth > maxDepth || typeof schema["type"] !== "string") throw new Error("Service 方法 JSON Schema 无效。")
  const type = schema["type"]
  const keys: Record<string, readonly string[]> = {
    object: ["properties", "required", "additionalProperties"], array: ["items", "minItems", "maxItems"],
    string: ["minLength", "maxLength"], number: ["minimum", "maximum"], integer: ["minimum", "maximum"], boolean: [], null: [],
  }
  const allowed = keys[type]
  if (!Object.hasOwn(keys, type) || allowed === undefined || Object.keys(schema).some(key => !["type", "enum", "title", "description", ...allowed].includes(key))) throw new Error("Service 方法使用了不支持的 JSON Schema。")
  for (const key of ["title", "description"]) if (schema[key] !== undefined && (typeof schema[key] !== "string" || schema[key].length > 1024)) throw new Error("Service 方法 JSON Schema 描述无效。")
  const values = schema["enum"]
  if (values !== undefined && (!Array.isArray(values) || values.length === 0 || values.length > 100 || !values.every(scalar))) throw new Error("Service 方法 JSON Schema enum 无效。")
  if (type === "object") {
    const properties = schema["properties"] ?? {}
    if (!isObject(properties) || Object.keys(properties).length > 128) throw new Error("Service 方法 JSON Schema properties 无效。")
    for (const child of Object.values(properties)) assertSchema(child, depth + 1)
    const required = schema["required"] ?? []
    if (!Array.isArray(required) || required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key)) || new Set(required).size !== required.length) throw new Error("Service 方法 JSON Schema required 无效。")
    if (schema["additionalProperties"] !== undefined && typeof schema["additionalProperties"] !== "boolean") throw new Error("Service 方法 JSON Schema additionalProperties 无效。")
  }
  if (type === "array") {
    assertSchema(schema["items"], depth + 1)
    checkRange(schema, "minItems", "maxItems", true)
  }
  if (type === "string") checkRange(schema, "minLength", "maxLength", true)
  if (type === "number" || type === "integer") checkRange(schema, "minimum", "maximum", false)
}

export const validateJsonSchema = (schema: unknown): void => { assertSchema(schema, 0) }

const checkRange = (schema: Record<string, unknown>, min: string, max: string, nonnegative: boolean): void => {
  for (const key of [min, max]) {
    const value = schema[key]
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || (nonnegative && (!Number.isSafeInteger(value) || value < 0 || value > maxBytes)))) throw new Error("Service 方法 JSON Schema 范围无效。")
  }
  if (typeof schema[min] === "number" && typeof schema[max] === "number" && schema[min] > schema[max]) throw new Error("Service 方法 JSON Schema 范围无效。")
}

/** 验证结构、深度和体积，避免非 JSON 值或递归对象跨应用接口。 */
export const isServiceJson = (value: unknown): boolean => {
  const seen = new Set<object>()
  const visit = (item: unknown, depth: number): boolean => {
    if (scalar(item)) return true
    if (depth > maxDepth || typeof item !== "object" || item === null || seen.has(item)) return false
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false
    seen.add(item)
    const values = Array.isArray(item) ? Array.from(item) : Object.values(item)
    const valid = values.length <= 4096 && values.every(child => visit(child, depth + 1))
    seen.delete(item)
    return valid
  }
  if (!visit(value, 0)) return false
  try { return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxBytes } catch { return false }
}

export const matchesServiceSchema = (value: unknown, schema: Record<string, unknown>): boolean => {
  const type = schema["type"]
  const values = schema["enum"]
  if (Array.isArray(values) && !values.some(candidate => Object.is(value, candidate))) return false
  if (type === "null") return value === null
  if (type === "boolean") return typeof value === "boolean"
  if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || (type === "integer" && !Number.isInteger(value))) return false
    return (typeof schema["minimum"] !== "number" || value >= schema["minimum"]) && (typeof schema["maximum"] !== "number" || value <= schema["maximum"])
  }
  if (type === "string") {
    if (typeof value !== "string") return false
    const length = [...value].length
    return (typeof schema["minLength"] !== "number" || length >= schema["minLength"]) && (typeof schema["maxLength"] !== "number" || length <= schema["maxLength"])
  }
  if (type === "array") {
    if (!Array.isArray(value) || (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) || (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"])) return false
    return value.every(item => matchesServiceSchema(item, schema["items"] as Record<string, unknown>))
  }
  if (type === "object") {
    if (!isObject(value)) return false
    const properties = (schema["properties"] ?? {}) as Record<string, Record<string, unknown>>
    const required = (schema["required"] ?? []) as string[]
    if (required.some(key => !Object.hasOwn(value, key))) return false
    return Object.entries(value).every(([key, item]) => !Object.hasOwn(properties, key) ? schema["additionalProperties"] !== false : matchesServiceSchema(item, properties[key]!))
  }
  return false
}
