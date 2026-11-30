import { createHash, randomUUID } from "node:crypto"
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappInstallCandidate, SubappPackageManifest } from "@pi/shared-types"

import { validateSubappExtensionManifest } from "./extension-manifest.ts"

const idPattern = /^[a-z][a-z0-9-]{0,63}$/
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$/
const maxPackageBytes = 20 * 1024 * 1024

export class SubappPackageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SubappPackageError"
  }
}

/**
 * M1 package store：只接收 Host 已构建的静态 bundle，校验并以内容 hash 冻结版本。
 * 它从不 import / evaluate package JS；真正的 build worker 会在后续替换 `sourceDirectory` 的产出方。
 */
export class SubappPackageStore {
  readonly #root: string

  constructor(dataRoot: string) {
    this.#root = path.join(path.resolve(dataRoot), "subapps", "packages")
  }

  async publish(manifest: SubappPackageManifest, sourceDirectory: string): Promise<{ packageHash: string; directory: string }> {
    validateManifest(manifest)
    const source = path.resolve(sourceDirectory)
    await assertBundle(source)
    const packageHash = await hashBundle(manifest, source)
    const directory = path.join(this.#root, manifest.packageId, "versions", manifest.packageVersion)
    const existing = await readExistingHash(directory)
    if (existing !== undefined) {
      if (existing !== packageHash) throw new SubappPackageError("相同 packageVersion 已存在不同内容，拒绝覆盖不可变 package。")
      return { packageHash, directory }
    }

    const staging = `${directory}.staging-${randomUUID()}`
    await mkdir(path.dirname(directory), { recursive: true })
    try {
      await cp(source, staging, { recursive: true, dereference: false, errorOnExist: true })
      await writeFile(path.join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
      await writeFile(path.join(staging, ".package-hash"), `${packageHash}\n`, "utf8")
      await rename(staging, directory)
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    return { packageHash, directory }
  }
}

/** 内存候选 token：renderer 只能显示确认，不能替换 package 或跨 sender 消费。 */
export class SubappInstallCandidateStore {
  readonly #candidates = new Map<string, SubappInstallCandidate>()

  create(input: Omit<SubappInstallCandidate, "candidateId" | "expiresAt"> & { ttlMs: number; now?: number }): SubappInstallCandidate {
    const now = input.now ?? Date.now()
    const candidate: SubappInstallCandidate = {
      candidateId: randomUUID(),
      packageHash: input.packageHash,
      manifest: input.manifest,
      trustedSenderId: input.trustedSenderId,
      expiresAt: now + input.ttlMs,
    }
    this.#candidates.set(candidate.candidateId, candidate)
    return candidate
  }

  inspect(candidateId: string, trustedSenderId: number, now: number = Date.now()): SubappInstallCandidate {
    const candidate = this.#candidates.get(candidateId)
    if (candidate === undefined) throw new SubappPackageError("安装候选不存在。")
    if (candidate.trustedSenderId !== trustedSenderId) throw new SubappPackageError("安装候选不属于当前可信 sender。")
    if (candidate.expiresAt <= now) throw new SubappPackageError("安装候选已过期。")
    if (candidate.consumedAt !== undefined) throw new SubappPackageError("安装候选只能确认一次。")
    return candidate
  }

  consume(candidateId: string, trustedSenderId: number, now: number = Date.now()): SubappInstallCandidate {
    const candidate = this.inspect(candidateId, trustedSenderId, now)
    const consumed = { ...candidate, consumedAt: now }
    this.#candidates.set(candidateId, consumed)
    return consumed
  }
}

const validateManifest = (manifest: SubappPackageManifest): void => {
  if (manifest.formatVersion !== 1 || manifest.apiVersion !== 1) throw new SubappPackageError("不支持的 Subapp package / API 版本。")
  if (manifest.minimumHostVersion !== undefined && !versionPattern.test(manifest.minimumHostVersion)) throw new SubappPackageError("minimumHostVersion 必须是 semver。")
  if (manifest.storageSchemaVersion !== undefined && (!Number.isInteger(manifest.storageSchemaVersion) || manifest.storageSchemaVersion < 1)) throw new SubappPackageError("storageSchemaVersion 必须为正整数。")
  if (!idPattern.test(manifest.packageId) || !versionPattern.test(manifest.packageVersion))
    throw new SubappPackageError("packageId 或 packageVersion 格式无效。")
  if (manifest.name.trim() === "" || manifest.description.trim() === "") throw new SubappPackageError("package 必须包含名称和描述。")
  if (manifest.ui.entry !== "ui/index.html" || manifest.service.entry !== "service/index.js")
    throw new SubappPackageError("当前 package format 只允许固定的 UI / Service 入口。")
  if (manifest.extension !== undefined) {
    validateSubappExtensionManifest(manifest.extension)
    const requested = new Set(manifest.capabilities.map(capability => capability.name))
    for (const tool of manifest.extension.tools)
      for (const capability of tool.requiredCapabilities)
        if (!requested.has(capability)) throw new SubappPackageError(`Extension Tool 请求了未在 package manifest 声明的 capability：${capability}。`)
  }
  const names = new Set<string>()
  for (const capability of manifest.capabilities) {
    if (capability.reason.trim() === "" || names.has(capability.name)) throw new SubappPackageError("capability 声明重复或缺少用途说明。")
    names.add(capability.name)
  }
}

const assertBundle = async (directory: string): Promise<void> => {
  const required = ["ui/index.html", "service/index.js"]
  let bytes = 0
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name)
      const stat = await lstat(target)
      if (stat.isSymbolicLink()) throw new SubappPackageError("package bundle 不允许 symlink。")
      if (stat.isDirectory()) await walk(target)
      else if (stat.isFile()) {
        bytes += stat.size
        if (bytes > maxPackageBytes) throw new SubappPackageError("package bundle 超过大小上限。")
      } else throw new SubappPackageError("package bundle 包含不支持的文件类型。")
    }
  }
  await walk(directory)
  for (const relative of required) {
    const stat = await lstat(path.join(directory, relative)).catch(() => undefined)
    if (stat?.isFile() !== true) throw new SubappPackageError(`package bundle 缺少 ${relative}。`)
  }
}

const hashBundle = async (manifest: SubappPackageManifest, directory: string): Promise<string> => {
  const hash = createHash("sha256")
  hash.update(JSON.stringify(manifest))
  const files: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(target)
      else if (entry.isFile()) files.push(path.relative(directory, target))
    }
  }
  await walk(directory)
  for (const relative of files.sort()) {
    hash.update(relative)
    hash.update(await readFile(path.join(directory, relative)))
  }
  return hash.digest("hex")
}

const readExistingHash = async (directory: string): Promise<string | undefined> =>
  await readFile(path.join(directory, ".package-hash"), "utf8").then(value => value.trim()).catch(() => undefined)
