/** Subapp 平台的稳定公开契约；不得包含 Electron、Node 或宿主内部对象。 */

export type SubappCapabilityName =
  | "workspace.read"
  | "workspace.write"
  | "command.run"
  | "network.fetch"
  | "network.directFetch"
  /** 允许在 Subapp iframe 中加载 manifest scope 声明的 HTTPS origin。 */
  | "external.embed"
  | "storage.kv"
  | "storage.records"
  | "storage.blobs"
  | "ai.run"
  | "knowledge.query"
  | "system.notify"
  | "jobs.manage"

export interface SubappCapabilityRequest {
  name: SubappCapabilityName
  required: boolean
  reason: string
  /** 例如 workspace root、command ID；旧网络 scope 保留用于兼容。 */
  scopes?: readonly string[]
}

export interface SubappExtensionToolManifest {
  name: string
  description: string
  /** 纯 JSON Schema 描述；Host 必须校验后转换，不执行 package callback。 */
  parameters: Record<string, unknown>
  requiredCapabilities: readonly SubappCapabilityName[]
  timeoutMs?: number
  maxResultBytes?: number
}

export interface SubappExtensionManifest {
  formatVersion: 1
  tools: readonly SubappExtensionToolManifest[]
}

/** Detached signature over `pi-subapp-package-v1:<immutable packageHash>`。 */
export interface SubappPackageSignature {
  keyId: string
  algorithm: "ed25519"
  signature: string
}

export interface SubappServiceMethod {
  name: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  allowedCallers: readonly "ui"[]
  requiredCapabilities: readonly SubappCapabilityName[]
}

/** 记录约束由 Host 在整个写入事务结束前执行。引用字段指向目标集合的记录 key。 */
export interface SubappRecordModel {
  collection: string
  schema: Record<string, unknown>
  keyField?: string
  indexes?: readonly string[]
  references?: readonly { field: string; collection: string }[]
}

/** 本地界面可以发布声明过的业务事件，每个事件触发一条应用任务。 */
export interface SubappJobEvent {
  name: string
  inputSchema: Record<string, unknown>
}

export type SubappStorageMigrationOperation =
  | { type: "renameField"; collection: string; from: string; to: string }
  | { type: "removeField"; collection: string; field: string }
  | { type: "setDefault"; collection: string; field: string; value: string | number | boolean | null }
  /** 缺省为 installation；workspace/conversation 操作分别作用于已有的各个持久 scope。 */
  | { type: "renameKvKey"; scope?: "installation" | "workspace" | "conversation"; from: string; to: string }
  | { type: "removeKvKey"; scope?: "installation" | "workspace" | "conversation"; key: string }
  | { type: "setKvDefault"; scope?: "installation" | "workspace" | "conversation"; key: string; value: string | number | boolean | null }
  /** 只修改同 scope 记录指定字段引用的 JSON object Blob。 */
  | { type: "renameBlobJsonField"; collection: string; blobField: string; from: string; to: string }
  | { type: "removeBlobJsonField"; collection: string; blobField: string; field: string }
  | { type: "setBlobJsonDefault"; collection: string; blobField: string; field: string; value: string | number | boolean | null }
  /** 原字节校验通过后替换二进制片段；Base64 使用标准编码。 */
  | { type: "spliceBlobBytes"; collection: string; blobField: string; offset: number; expectedBase64: string; replacementBase64: string }

export interface SubappStorageMigration {
  from: number
  to: number
  operations: readonly SubappStorageMigrationOperation[]
}

export interface SubappPackageManifest {
  /** v2 将存储写入限定为 Service；旧 Host 必须拒绝未知的格式版本。 */
  formatVersion: 1 | 2 | 3
  apiVersion: 1
  /** 可选的宿主最低 semver；Host 在 build / install 前失败关闭。 */
  minimumHostVersion?: string
  /** package 自己的 storage namespace schema 版本；迁移只能由 Host 调度。 */
  storageSchemaVersion?: number
  /** v3 才能声明；旧 Host 必须拒绝 v3，避免静默跳过数据约束。 */
  recordModels?: readonly SubappRecordModel[]
  storageMigrations?: readonly SubappStorageMigration[]
  jobEvents?: readonly SubappJobEvent[]
  packageId: string
  packageVersion: string
  name: string
  description: string
  ui: { entry: "ui/index.html" }
  service: { entry: "service/index.js"; methods?: readonly SubappServiceMethod[] }
  /** Origin allowlist enforced by the Host before any external iframe navigation. */
  embedOrigins?: readonly string[]
  /** Origins an embedded frame may navigate to for authentication; they are not iframe entry points. */
  embedRedirectOrigins?: readonly string[]
  /** Open this URL as the trusted Subapp UI itself, without an iframe wrapper. */
  externalUi?: { readonly url: string }
  capabilities: readonly SubappCapabilityRequest[]
  /** 静态 Tool 声明；Host 仅据此生成 proxy，绝不加载 package callback。 */
  extension?: SubappExtensionManifest
}

/** 最终 grant 保存 scope；能力名称本身不足以表达 workspace root 等边界。 */
export interface SubappCapabilityGrant {
  name: SubappCapabilityName
  scopes: readonly string[]
}

export interface SubappGrant {
  installationId: string
  packageId: string
  packageVersion: string
  grantedAt: number
  capabilities: readonly SubappCapabilityName[]
  /** 与 capabilities 同步的最终 scope 快照；缺项等于该能力没有 scope。 */
  scopedCapabilities: readonly SubappCapabilityGrant[]
}

export type SubappInstallationState =
  | "candidate"
  | "confirmed"
  | "installed"
  | "starting"
  | "ready"
  | "disabled"
  | "failed"
  | "upgrading"
  | "removing"

export interface SubappInstallation {
  installationId: string
  packageId: string
  /** 用户自定义显示名称；不改变应用包身份。 */
  displayName?: string
  /** 用户为此安装实例选择的模型；缺省时使用宿主默认模型。 */
  aiModelId?: string
  packageVersion: string
  packageHash: string
  state: SubappInstallationState
  createdAt: number
  updatedAt: number
  grant: SubappGrant
  /** 升级已中断，必须由用户明确选择后才能尝试继续当前版本。 */
  recovery?: { kind: "upgrade"; message: string; retryAllowed: boolean }
}

export type SubappPackageTrustStatus = "unsigned" | "trusted" | "local"

export interface SubappInstallCandidate {
  candidateId: string
  packageHash: string
  /** Host 已验签后的安装来源摘要；renderer 不可填写或提升它。 */
  trust: { status: SubappPackageTrustStatus; publisherKeyId?: string }
  manifest: SubappPackageManifest
  trustedSenderId: number
  expiresAt: number
  consumedAt?: number
}

/** Public SDK v1 的低风险操作；payload 不包含 installationId，可信身份由 WebContents 重算。 */
export type SubappDiagnosticKind = "sdk" | "jobs"
export interface SubappDiagnosticEvent {
  at: number
  installationId: string
  state?: string
  operation?: string
  outcome?: string
  code?: string
  usage?: { aiTokens: number; networkBytes: number; blobBytes: number }
}

export type SubappJobTrigger = "manual" | "schedule" | "event"
export type SubappJobState = "queued" | "running" | "succeeded" | "failed" | "cancelled"

export interface SubappJobSummary {
  jobId: string
  installationId: string
  trigger: SubappJobTrigger
  state: SubappJobState
  createdAt: number
  updatedAt: number
  scheduledAt?: number
  attempt: number
  progress?: { current: number; total?: number }
  error?: { code: string }
}

/** 子应用仅能读取本安装实例由应用提交的任务状态，不返回任务输入或其他安装实例的标识。 */
export interface SubappJobStatus {
  jobId: string
  state: SubappJobState
  createdAt: number
  updatedAt: number
  scheduledAt?: number
  repeatEveryMs?: number
  lastSucceededAt?: number
  attempt: number
  progress?: { current: number; total?: number; message?: string }
  error?: { code: string }
}

export interface SubappJob {
  jobId: string
  installationId: string
  trigger: SubappJobTrigger
  /** 应用 UI 提交的任务需继续拥有 jobs.manage 授权才能派发。旧记录缺省为宿主任务。 */
  origin?: "subapp"
  state: SubappJobState
  createdAt: number
  updatedAt: number
  /** 下一次计划时间，Unix 毫秒；宿主关闭期间不执行。 */
  scheduledAt?: number
  /** 周期任务的间隔与初始时间；重启时恢复当前 scheduledAt。 */
  recurrence?: { everyMs: number; firstAt: number }
  lastSucceededAt?: number
  /** 提交去重键的摘要；只在该任务记录保留期间有效。 */
  idempotencyKeyHash?: string
  idempotencyNamespace?: "event" | "outbox"
  input: Record<string, unknown>
  /** 已启动次数；retry 由 Host Scheduler 记录，Subapp 不可伪造。 */
  attempt: number
  progress?: { current: number; total?: number; message?: string }
  error?: { code: string; message: string }
}

export type SubappSdkOperation = "storage.kv.get" | "storage.kv.set" | "storage.kv.delete" | "storage.transaction" | "storage.transactionAndEmit" | "storage.transaction.callback.version" | "storage.transaction.callback.commit" | "storage.transaction.callback.commitAndEmit" | "storage.transaction.callback.query" | "storage.records.get" | "storage.records.put" | "storage.records.list" | "storage.records.query" | "storage.records.batch" | "storage.records.conditionalBatch" | "storage.records.transaction" | "storage.records.transactionAndEmit" | "storage.blobs.put" | "storage.blobs.get" | "storage.blobs.delete" | "workspace.read" | "workspace.list" | "system.notify" | "network.fetch" | "ai.run" | "ai.models" | "service.call" | "jobs.enqueue" | "jobs.schedule" | "jobs.scheduleRecurring" | "jobs.emitEvent" | "jobs.get" | "jobs.list" | "jobs.cancel" | "jobs.delete"

export type SubappRecordMutation =
  | { type: "put"; collection: string; key: string; value: unknown }
  | { type: "delete"; collection: string; key: string }

export type SubappRecordCondition =
  | { collection: string; key: string; exists: false }
  | { collection: string; key: string; exists: true; value: unknown }

export type SubappConditionalBatchResult = { ok: true } | { ok: false; conflictIndex: number }

export type SubappRecordFilter =
  | { field: string; equals: string | number | boolean | null }
  | { field: string; gt: number }
  | { field: string; gte: number }
  | { field: string; lt: number }
  | { field: string; lte: number }

export interface SubappRecordQuery {
  limit?: number
  after?: string
  filters?: readonly SubappRecordFilter[]
}

export interface SubappRecordPage {
  records: readonly { key: string; value: unknown }[]
  nextCursor?: string
}

export type SubappRecordTransactionAction = SubappRecordMutation
  | { type: "get"; collection: string; key: string }
  | { type: "query"; collection: string; options?: SubappRecordQuery }

export type SubappRecordTransactionResult =
  | { ok: true; results: readonly (null | { record: { key: string; value: unknown } | null } | { page: SubappRecordPage })[] }
  | { ok: false; conflictIndex: number }

export type SubappStorageTransactionCondition = SubappRecordCondition
  | { type: "kv"; key: string; exists: false }
  | { type: "kv"; key: string; exists: true; value: unknown }

export type SubappStorageTransactionAction = SubappRecordTransactionAction
  | { type: "kv.get"; key: string }
  | { type: "kv.set"; key: string; value: unknown }
  | { type: "kv.delete"; key: string }

export type SubappStorageTransactionResult =
  | { ok: true; results: readonly (null | { record: { key: string; value: unknown } | null } | { page: SubappRecordPage } | { kv: { exists: false } | { exists: true; value: unknown } })[] }
  | { ok: false; conflictIndex: number }

export interface SubappCallbackTransaction {
  kv: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): void
    delete(key: string): void
  }
  records: {
    get(collection: string, key: string): Promise<{ key: string; value: unknown } | undefined>
    query(collection: string, options?: SubappRecordQuery): Promise<SubappRecordPage>
    put(collection: string, key: string, value: unknown): void
    delete(collection: string, key: string): void
  }
}
export type SubappCallbackTransactionResult<T> = { ok: true; value: T } | { ok: false; reason: "conflict" }
export type SubappCallbackEventTransactionResult = { ok: true; jobId: string } | { ok: false; reason: "conflict" }

export interface SubappTransactionalEvent { name: string; eventId: string; data: Record<string, unknown> }
export type SubappRecordEventTransactionResult =
  | (Extract<SubappRecordTransactionResult, { ok: true }> & { jobId: string })
  | Extract<SubappRecordTransactionResult, { ok: false }>
export type SubappStorageEventTransactionResult =
  | (Extract<SubappStorageTransactionResult, { ok: true }> & { jobId: string })
  | Extract<SubappStorageTransactionResult, { ok: false }>

export interface SubappSdkRequest {
  operation: SubappSdkOperation
  payload: Record<string, unknown>
}

export interface SubappInstallReview {
  candidateId: string
  packageHash: string
  trust: { status: SubappPackageTrustStatus; publisherKeyId?: string }
  expiresAt: number
  manifest: SubappPackageManifest
  upgradeTargets: readonly SubappUpgradeTarget[]
  /** 当前 package 无法验证，因而不能作为升级目标的安装实例数。 */
  unavailableUpgradeTargets: number
}

export interface SubappUpgradeTarget {
  installation: SubappInstallation
  storageSchemaVersion: number
  /** 来自已验证的当前 package，用于审核存储写入边界的变化。 */
  storageWriteAccess: "service" | "ui-and-service"
  /** Host 绑定候选、调用方和安装实例当前状态的审核凭据。 */
  reviewToken: string
}

export interface SubappInstallConfirmation {
  candidateId: string
  grantedCapabilities: readonly SubappCapabilityName[]
}

export interface SubappUpgradeConfirmation extends SubappInstallConfirmation {
  installationId: string
  reviewToken: string
}

export interface SubappRuntimeStatus {
  installationId: string
  ui: "stopped" | "starting" | "ready" | "failed"
  service: "stopped" | "starting" | "ready" | "failed"
  updatedAt: number
  error?: { code: string; message: string }
}
