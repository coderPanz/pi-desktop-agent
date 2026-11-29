/** Subapp 平台的稳定公开契约；不得包含 Electron、Node 或宿主内部对象。 */

export type SubappCapabilityName =
  | "workspace.read"
  | "workspace.write"
  | "command.run"
  | "network.fetch"
  | "network.directFetch"
  | "storage.kv"
  | "storage.records"
  | "storage.blobs"
  | "ai.run"
  | "knowledge.query"
  | "system.notify"

export interface SubappCapabilityRequest {
  name: SubappCapabilityName
  required: boolean
  reason: string
  /** 例如 workspace root、network host、command ID；由 Host 而非 renderer 解释。 */
  scopes?: readonly string[]
}

export interface SubappPackageManifest {
  formatVersion: 1
  apiVersion: 1
  packageId: string
  packageVersion: string
  name: string
  description: string
  ui: { entry: "ui/index.html" }
  service: { entry: "service/index.js" }
  capabilities: readonly SubappCapabilityRequest[]
}

export interface SubappGrant {
  installationId: string
  packageId: string
  packageVersion: string
  grantedAt: number
  capabilities: readonly SubappCapabilityName[]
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
  packageVersion: string
  packageHash: string
  state: SubappInstallationState
  createdAt: number
  updatedAt: number
  grant: SubappGrant
}

export interface SubappInstallCandidate {
  candidateId: string
  packageHash: string
  manifest: SubappPackageManifest
  trustedSenderId: number
  expiresAt: number
  consumedAt?: number
}

export interface SubappInstallReview {
  candidateId: string
  packageHash: string
  expiresAt: number
  manifest: SubappPackageManifest
}

export interface SubappInstallConfirmation {
  candidateId: string
  grantedCapabilities: readonly SubappCapabilityName[]
}

export interface SubappRuntimeStatus {
  installationId: string
  ui: "stopped" | "starting" | "ready" | "failed"
  service: "stopped" | "starting" | "ready" | "failed"
  updatedAt: number
  error?: { code: string; message: string }
}
