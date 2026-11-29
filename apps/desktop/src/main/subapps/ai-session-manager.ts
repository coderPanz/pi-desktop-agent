import path from "node:path"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createModels, type Models } from "@earendil-works/pi-ai"
import type { ConversationId } from "@earendil-works/pi-durable"
import { createPiRegistry, createStorage, HarnessHost } from "@pi/core"

export interface SubappContextSnapshot {
  /** 用户显式选择并发送给 Subapp 的快照标识；不是主对话 ID。 */
  id: string
  createdAt: number
  source: "user-selected-main-conversation"
}

export interface SubappAiSession {
  installationId: string
  /** 供 SDK / IPC 使用的 Subapp 作用域身份，不能拿它访问宿主 Conversation。 */
  sessionId: string
  /** 只在 Host 内部使用；不暴露给 Subapp renderer。 */
  conversationId: ConversationId
  storageFile: string
  toolNames: readonly string[]
  contextSnapshot?: SubappContextSnapshot
}

export interface SubappAiSessionManagerOptions {
  dataRoot: string
  models?: Models | (() => Models)
}

type OpenSession = {
  session: SubappAiSession
  host: HarnessHost
}

const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

/**
 * P0 独立 AI Session 管理器。
 *
 * 关键点：它从不接收 DesktopRuntime / 主 Harness / 主 Conversation，因此没有 fork、读取或枚举
 * 主对话的入口。每个 installation 都在自己单独的 SQLite storage 中打开 Harness，默认 registry
 * 为空；后续只允许把 Capability Broker 生成的 scoped proxy tools 安装进去。
 */
export class SubappAiSessionManager {
  readonly #dataRoot: string
  readonly #models: Models | (() => Models)
  readonly #open = new Map<string, OpenSession>()

  constructor(options: SubappAiSessionManagerOptions) {
    this.#dataRoot = path.resolve(options.dataRoot)
    this.#models = options.models ?? createModels()
  }

  async openDefault(
    installationId: string,
    contextSnapshot?: SubappContextSnapshot,
  ): Promise<SubappAiSession> {
    this.#assertInstallationId(installationId)
    const existing = this.#open.get(installationId)
    if (existing !== undefined) return existing.session

    const storageFile = path.join(this.#dataRoot, "installations", installationId, "ai", "session.sqlite")
    const storage = await createStorage({ kind: "file", file: storageFile })
    // 不从 DesktopRuntime 复制 registry；空 registry 是 capability 的失败关闭基线。
    const registry = createPiRegistry()
    const host = await HarnessHost.open({ storage, registry, models: this.#models }, BACKGROUND_CONTEXT)
    const session: SubappAiSession = {
      installationId,
      sessionId: `subapp:${installationId}:default`,
      conversationId: host.root.id,
      storageFile,
      toolNames: registry.snapshot().tools().map(({ tool }) => tool.name),
      ...(contextSnapshot === undefined ? {} : { contextSnapshot }),
    }
    this.#open.set(installationId, { session, host })
    return session
  }

  /** 安装删除或应用退出时关闭该 installation 自己的 Harness；不会触碰主 Harness。 */
  async closeInstallation(installationId: string): Promise<void> {
    const opened = this.#open.get(installationId)
    if (opened === undefined) return
    this.#open.delete(installationId)
    await opened.host.close(BACKGROUND_CONTEXT)
  }

  async close(): Promise<void> {
    await Promise.all([...this.#open.keys()].map(async installationId => await this.closeInstallation(installationId)))
  }

  #assertInstallationId(installationId: string): void {
    if (!installationIdPattern.test(installationId))
      throw new Error("Subapp AI Session 需要受验证的 installationId。")
  }
}
