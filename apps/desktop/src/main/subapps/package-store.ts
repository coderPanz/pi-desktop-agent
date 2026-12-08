import { createHash, randomUUID } from "node:crypto"
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type { SubappInstallCandidate, SubappPackageManifest, SubappPackageSignature } from "@pi/shared-types"

import { validateSubappExtensionManifest } from "./extension-manifest.ts"
import { SubappPackageTrustStore } from "./package-trust.ts"
import { validateJsonSchema, validateServiceMethods } from "./service-schema.ts"
import { validateRecordModels } from "./record-models.ts"
import { migrationCapabilities, validateMigrationPlan } from "./migration-plan.ts"

const idPattern = /^[a-z][a-z0-9-]{0,63}$/
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$/
const maxPackageBytes = 20 * 1024 * 1024
const secureOriginPattern = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/
const localTestOriginPattern = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}$/
const metadataFiles = new Set(["manifest.json", ".package-hash", ".package-hash-version", ".package-signature.json"])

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
  readonly #trust: SubappPackageTrustStore

  constructor(dataRoot: string, options: { trust?: SubappPackageTrustStore } = {}) {
    this.#root = path.join(path.resolve(dataRoot), "subapps", "packages")
    this.#trust = options.trust ?? new SubappPackageTrustStore()
  }

  async publish(manifest: SubappPackageManifest, sourceDirectory: string, signatureOrSigner?: SubappPackageSignature | ((packageHash: string) => SubappPackageSignature)): Promise<{ packageHash: string; directory: string; trust: SubappInstallCandidate["trust"] }> {
    validateManifest(manifest)
    const source = path.resolve(sourceDirectory)
    await assertSubappBundle(source)
    for (const name of await readdir(source)) if (metadataFiles.has(name)) throw new SubappPackageError("package bundle 包含保留的元数据文件。")
    const packageHash = await hashSubappPackage(manifest, source)
    const signature = typeof signatureOrSigner === "function" ? signatureOrSigner(packageHash) : signatureOrSigner
    const status = this.#trust.verify(packageHash, signature)
    const directory = path.join(this.#root, manifest.packageId, "versions", manifest.packageVersion)
    const existing = await readExistingHash(directory)
    if (existing !== undefined) {
      if (existing !== packageHash) throw new SubappPackageError("相同 packageVersion 已存在不同内容，拒绝覆盖不可变 package。")
      const verified = await verifySubappPackage(directory, { packageId: manifest.packageId, packageVersion: manifest.packageVersion, packageHash }, this.#trust)
      // 不允许把已发布的 unsigned artifact 事后标成 signed；签名也是 immutable provenance 的一部分。
      if (signature !== undefined) {
        const recorded = await readFile(path.join(directory, ".package-signature.json"), "utf8").then(value => JSON.parse(value) as SubappPackageSignature).catch(() => undefined)
        if (recorded === undefined || JSON.stringify(recorded) !== JSON.stringify(signature)) throw new SubappPackageError("已存在 package 的签名 provenance 不一致，拒绝覆盖。")
      }
      return { packageHash, directory, trust: verified.trust }
    }

    const staging = `${directory}.staging-${randomUUID()}`
    await mkdir(path.dirname(directory), { recursive: true })
    try {
      await cp(source, staging, { recursive: true, dereference: false, errorOnExist: true })
      await writeFile(path.join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
      await writeFile(path.join(staging, ".package-hash"), `${packageHash}\n`, "utf8")
      await writeFile(path.join(staging, ".package-hash-version"), "2\n", "utf8")
      if (signature !== undefined) await writeFile(path.join(staging, ".package-signature.json"), `${JSON.stringify(signature)}\n`, "utf8")
      await verifySubappPackage(staging, { packageId: manifest.packageId, packageVersion: manifest.packageVersion, packageHash }, this.#trust)
      await rename(staging, directory)
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
    return { packageHash, directory, trust: signature === undefined ? { status } : { status, publisherKeyId: signature.keyId } }
  }
}

/** 安装及启动时按当前信任策略重算内容，而不是信任可被修改的 hash 文件。 */
export const verifySubappPackage = async (
  directory: string,
  expected: { packageId: string; packageVersion: string; packageHash: string },
  trust: SubappPackageTrustStore,
): Promise<{ manifest: SubappPackageManifest; trust: SubappInstallCandidate["trust"] }> => {
  if (!idPattern.test(expected.packageId) || !versionPattern.test(expected.packageVersion) || !/^[a-f0-9]{64}$/.test(expected.packageHash))
    throw new SubappPackageError("installation package 引用无效。")
  await assertSubappBundle(directory)
  let manifest: SubappPackageManifest
  let signature: SubappPackageSignature | undefined
  let hashVersion: string | undefined
  try {
    manifest = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8")) as SubappPackageManifest
    const content = await readFile(path.join(directory, ".package-signature.json"), "utf8").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    })
    signature = content === undefined ? undefined : JSON.parse(content) as SubappPackageSignature
    hashVersion = await readFile(path.join(directory, ".package-hash-version"), "utf8").then(value => value.trim()).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    })
  } catch { throw new SubappPackageError("package 元数据缺失或无效。") }
  try { validateManifest(manifest) }
  catch (error) {
    if (error instanceof TypeError) throw new SubappPackageError("package manifest 结构无效。")
    throw error
  }
  if (manifest.packageId !== expected.packageId || manifest.packageVersion !== expected.packageVersion || await readExistingHash(directory) !== expected.packageHash)
    throw new SubappPackageError("installation 引用的 package 版本或 hash 不匹配。")
  if (hashVersion !== undefined && hashVersion !== "2") throw new SubappPackageError("不支持的 package hash 版本。")
  // 旧格式没有长度边界，签名无法唯一绑定文件布局，不能作为受信任签名恢复。
  if (hashVersion === undefined && signature !== undefined) throw new SubappPackageError("旧版 package 签名摘要不安全；请重新构建并安装新版本。")
  if (await hashSubappPackage(manifest, directory, { published: true, legacy: hashVersion === undefined }) !== expected.packageHash)
    throw new SubappPackageError("package 内容 hash 不匹配。")
  if (signature !== undefined && (typeof signature !== "object" || signature === null || typeof signature.keyId !== "string" || typeof signature.signature !== "string"))
    throw new SubappPackageError("package 签名元数据无效。")
  const status = trust.verify(expected.packageHash, signature)
  return { manifest, trust: signature === undefined ? { status } : { status, publisherKeyId: signature.keyId } }
}

/** 内存候选 token：renderer 只能显示确认，不能替换 package 或跨 sender 消费。 */
export class SubappInstallCandidateStore {
  readonly #candidates = new Map<string, SubappInstallCandidate>()

  create(input: Omit<SubappInstallCandidate, "candidateId" | "expiresAt"> & { ttlMs: number; now?: number }): SubappInstallCandidate {
    const now = input.now ?? Date.now()
    const candidate: SubappInstallCandidate = {
      candidateId: randomUUID(),
      packageHash: input.packageHash,
      trust: input.trust,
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
  if ((manifest.formatVersion !== 1 && manifest.formatVersion !== 2 && manifest.formatVersion !== 3) || manifest.apiVersion !== 1) throw new SubappPackageError("不支持的 Subapp package / API 版本。")
  if (manifest.minimumHostVersion !== undefined && !versionPattern.test(manifest.minimumHostVersion)) throw new SubappPackageError("minimumHostVersion 必须是 semver。")
  if (manifest.storageSchemaVersion !== undefined && (!Number.isSafeInteger(manifest.storageSchemaVersion) || manifest.storageSchemaVersion < 1)) throw new SubappPackageError("storageSchemaVersion 必须为正整数。")
  if (manifest.recordModels !== undefined) {
    if (manifest.formatVersion !== 3 || manifest.storageSchemaVersion === undefined || !manifest.capabilities.some(capability => capability.name === "storage.records")) throw new SubappPackageError("记录模型需要 v3、storageSchemaVersion 和 storage.records。")
    try { validateRecordModels(manifest.recordModels) }
    catch (error) { throw new SubappPackageError(error instanceof Error ? error.message : "记录模型无效。") }
  }
  if (manifest.storageMigrations !== undefined) {
    if (manifest.formatVersion !== 3 || manifest.storageSchemaVersion === undefined || !manifest.capabilities.some(capability => capability.name === "storage.records" || capability.name === "storage.kv")) throw new SubappPackageError("数据迁移需要 v3、storageSchemaVersion 和存储能力。")
    try { validateMigrationPlan(manifest.storageMigrations, manifest.storageSchemaVersion) }
    catch (error) { throw new SubappPackageError(error instanceof Error ? error.message : "数据迁移声明无效。") }
    for (const required of migrationCapabilities(manifest.storageMigrations)) {
      if (!manifest.capabilities.some(capability => capability.name === required)) throw new SubappPackageError(`数据迁移需要声明 ${required}。`)
    }
  }
  if (manifest.jobEvents !== undefined) {
    if (manifest.formatVersion !== 3 || !manifest.capabilities.some(capability => capability.name === "jobs.manage") || !Array.isArray(manifest.jobEvents) || manifest.jobEvents.length === 0 || manifest.jobEvents.length > 32) throw new SubappPackageError("任务事件需要 v3、jobs.manage 和 1 至 32 个声明。")
    const events = new Set<string>()
    for (const event of manifest.jobEvents) {
      if (typeof event !== "object" || event === null || Array.isArray(event) || Object.keys(event).some(key => !["name", "inputSchema"].includes(key)) || typeof event.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(event.name) || events.has(event.name)) throw new SubappPackageError("任务事件名称无效或重复。")
      try { validateJsonSchema(event.inputSchema) } catch (error) { throw new SubappPackageError(error instanceof Error ? error.message : "任务事件 schema 无效。") }
      if (event.inputSchema["type"] !== "object") throw new SubappPackageError("任务事件输入 schema 必须是 object。")
      events.add(event.name)
    }
  }
  if (!idPattern.test(manifest.packageId) || !versionPattern.test(manifest.packageVersion))
    throw new SubappPackageError("packageId 或 packageVersion 格式无效。")
  if (manifest.name.trim() === "" || manifest.description.trim() === "") throw new SubappPackageError("package 必须包含名称和描述。")
  if (manifest.ui.entry !== "ui/index.html" || manifest.service.entry !== "service/index.js")
    throw new SubappPackageError("当前 package format 只允许固定的 UI / Service 入口。")
  if (manifest.service.methods !== undefined) {
    try { validateServiceMethods(manifest.service.methods, manifest.capabilities.map(capability => capability.name)) }
    catch (error) { throw new SubappPackageError(error instanceof Error ? error.message : "Service 方法声明无效。") }
  }
  if (manifest.extension !== undefined) {
    validateSubappExtensionManifest(manifest.extension)
    const requested = new Set(manifest.capabilities.map(capability => capability.name))
    for (const tool of manifest.extension.tools)
      for (const capability of tool.requiredCapabilities)
        if (capability !== "network.fetch" && capability !== "network.directFetch" && !requested.has(capability)) throw new SubappPackageError(`Extension Tool 请求了未在 package manifest 声明的 capability：${capability}。`)
  }
  const names = new Set<string>()
  for (const capability of manifest.capabilities) {
    if (capability.reason.trim() === "" || names.has(capability.name)) throw new SubappPackageError("capability 声明重复或缺少用途说明。")
    names.add(capability.name)
  }
  const embedOrigins = manifest.embedOrigins ?? []
  const redirectOrigins = manifest.embedRedirectOrigins ?? []
  const externalUi = manifest.externalUi
  // 本地 loopback 仅用于 Host 自己的隔离嵌入 E2E；真实 package 必须使用 HTTPS。
  if (embedOrigins.some(origin => !secureOriginPattern.test(origin) && !(process.env.NODE_ENV === "test" && localTestOriginPattern.test(origin)))) throw new SubappPackageError("embedOrigins 只允许明确的 HTTPS origin。")
  if (new Set(embedOrigins).size !== embedOrigins.length) throw new SubappPackageError("embedOrigins 不能重复。")
  if (redirectOrigins.some(origin => !secureOriginPattern.test(origin))) throw new SubappPackageError("embedRedirectOrigins 只允许明确的 HTTPS origin。")
  if (new Set(redirectOrigins).size !== redirectOrigins.length) throw new SubappPackageError("embedRedirectOrigins 不能重复。")
  if (externalUi !== undefined) {
    const externalOrigin = normalizedHttpsOrigin(externalUi.url)
    const testOrigin = process.env.NODE_ENV === "test" && normalLocalTestUrl(externalUi.url)
    if ((externalOrigin === undefined && !testOrigin) || (!testOrigin && !embedOrigins.includes(externalOrigin!))) throw new SubappPackageError("externalUi 必须是 embedOrigins 中声明的 HTTPS origin。")
  }
  const embed = manifest.capabilities.find(capability => capability.name === "external.embed")
  if (embedOrigins.length > 0 && embed === undefined) throw new SubappPackageError("声明 embedOrigins 时必须请求 external.embed capability。")
  if (embed !== undefined) {
    const scopes = embed.scopes ?? []
    // Keep legacy unprefixed origins, but never treat a redirect as a normal origin or vice versa.
    const origins = scopes.filter(scope => !scope.startsWith("redirect:")).map(scope => scope.replace(/^origin:/, ""))
    const redirects = scopes.filter(scope => scope.startsWith("redirect:")).map(scope => scope.slice("redirect:".length))
    if (embedOrigins.length === 0 || origins.length !== embedOrigins.length || redirects.length !== redirectOrigins.length ||
        new Set(origins).size !== origins.length || new Set(redirects).size !== redirects.length ||
        embedOrigins.some(origin => !origins.includes(origin)) || redirectOrigins.some(origin => !redirects.includes(origin)))
      throw new SubappPackageError("external.embed 的 origin 和 redirect scope 必须分别与声明完全一致。")
  }
}

/** 不可信 manifest 在构建前验证，结构错误不向调用方暴露内部异常。 */
export const validateSubappPackageManifest = (value: unknown): SubappPackageManifest => {
  try { validateManifest(value as SubappPackageManifest) }
  catch (error) {
    if (error instanceof SubappPackageError) throw error
    throw new SubappPackageError("package manifest 结构无效。")
  }
  return value as SubappPackageManifest
}

export const assertSubappBundle = async (directory: string): Promise<void> => {
  const required = ["ui/index.html", "service/index.js"]
  const root = await lstat(directory)
  if (!root.isDirectory() || root.isSymbolicLink()) throw new SubappPackageError("package bundle 根目录无效。")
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

const normalizedHttpsOrigin = (value: string): string | undefined => {
  try {
    const url = new URL(value)
    return url.protocol === "https:" ? url.origin : undefined
  } catch { return undefined }
}

const normalLocalTestUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  } catch { return false }
}

export const hashSubappPackage = async (manifest: SubappPackageManifest, directory: string, options: { published?: boolean; legacy?: boolean } = {}): Promise<string> => {
  const hash = createHash("sha256")
  const update = (value: string | Buffer): void => {
    const bytes = typeof value === "string" ? Buffer.from(value) : value
    if (!options.legacy) {
      const length = Buffer.alloc(8)
      length.writeBigUInt64BE(BigInt(bytes.byteLength))
      hash.update(length)
    }
    hash.update(bytes)
  }
  if (!options.legacy) hash.update("pi-subapp-package-hash-v2\0")
  update(JSON.stringify(manifest))
  const files: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (options.published && current === directory && metadataFiles.has(entry.name)) continue
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(target)
      else if (entry.isFile()) files.push(path.relative(directory, target))
    }
  }
  await walk(directory)
  for (const relative of files.sort()) {
    update(relative)
    update(await readFile(path.join(directory, relative)))
  }
  return hash.digest("hex")
}

const readExistingHash = async (directory: string): Promise<string | undefined> =>
  await readFile(path.join(directory, ".package-hash"), "utf8").then(value => value.trim()).catch(() => undefined)
