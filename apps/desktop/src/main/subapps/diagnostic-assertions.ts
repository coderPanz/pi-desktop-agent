import { isDeepStrictEqual } from "node:util"

type DiagnosticMismatch = { path: string; reason: "value" | "missing_field" | "extra_fields" | "array_length" }

/** 只返回预期中的字段位置和差异类型，不暴露 Service 返回值或实际结果中的额外字段名。 */
export const diagnosticMismatch = (actual: unknown, expected: unknown, subset: boolean): DiagnosticMismatch | undefined => {
  const visit = (value: unknown, wanted: unknown, path: string): DiagnosticMismatch | undefined => {
    if (Array.isArray(wanted)) {
      if (!Array.isArray(value)) return { path, reason: "value" }
      if (value.length !== wanted.length) return { path, reason: "array_length" }
      for (let index = 0; index < wanted.length; index += 1) {
        const mismatch = visit(value[index], wanted[index], `${path}[${index}]`)
        if (mismatch !== undefined) return mismatch
      }
      return undefined
    }
    if (typeof wanted === "object" && wanted !== null) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return { path, reason: "value" }
      const fields = Object.keys(wanted)
      for (const key of fields) {
        const childPath = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(key) ? `${path}.${key}` : `${path}[字段]`
        if (!Object.hasOwn(value, key)) return { path: childPath, reason: "missing_field" }
        const mismatch = visit((value as Record<string, unknown>)[key], (wanted as Record<string, unknown>)[key], childPath)
        if (mismatch !== undefined) return mismatch
      }
      if (!subset && Object.keys(value).length !== fields.length) return { path, reason: "extra_fields" }
      return undefined
    }
    return isDeepStrictEqual(value, wanted) ? undefined : { path, reason: "value" }
  }
  const mismatch = visit(actual, expected, "$")
  return mismatch === undefined ? undefined : { ...mismatch, path: mismatch.path.slice(0, 256) }
}
