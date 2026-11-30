import type { SubappExtensionManifest } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"

const name = /^[a-z][a-z0-9_]{0,63}$/
const maxTools = 16
const maxTimeoutMs = 60_000
const maxResultBytes = 64 * 1024

/** 静态 descriptor 的 Host 校验；只允许 JSON 数据，禁止 callback / import / executable 字段。 */
export const validateSubappExtensionManifest = (manifest: SubappExtensionManifest): void => {
  if (manifest.formatVersion !== 1) throw new SubappPackageError("不支持的 Subapp Extension Manifest 版本。")
  if (manifest.tools.length > maxTools) throw new SubappPackageError("Subapp Extension Tool 数量超过上限。")
  const names = new Set<string>()
  for (const tool of manifest.tools) {
    if (!name.test(tool.name) || names.has(tool.name)) throw new SubappPackageError("Extension Tool 名称无效或重复。")
    if (tool.description.trim() === "" || !isPlainObject(tool.parameters)) throw new SubappPackageError("Extension Tool 描述或 JSON Schema 无效。")
    if (tool.timeoutMs !== undefined && (!Number.isInteger(tool.timeoutMs) || tool.timeoutMs < 1 || tool.timeoutMs > maxTimeoutMs)) throw new SubappPackageError("Extension Tool timeout 超出范围。")
    if (tool.maxResultBytes !== undefined && (!Number.isInteger(tool.maxResultBytes) || tool.maxResultBytes < 1 || tool.maxResultBytes > maxResultBytes)) throw new SubappPackageError("Extension Tool 结果大小限制无效。")
    names.add(tool.name)
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
