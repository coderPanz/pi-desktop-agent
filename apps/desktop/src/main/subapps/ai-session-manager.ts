import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createModels, type Models } from "@earendil-works/pi-ai"
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable"
import type { SubappCapabilityName } from "@pi/shared-types"
import { createPiRegistry, createStorage, HarnessHost } from "@pi/core"

import { scopedCodingTools, type ScopedCodingTool } from "./scoped-coding-tools.ts"

export interface SubappContextSnapshot {
  /** 用户显式选择并发送给 Subapp 的快照标识；不是主对话 ID。 */
  id: string
  createdAt: number
  source: "user-selected-main-conversation"
  /** 仅由用户显式选中的主对话内容生成；无此字段时只保存引用元数据。 */
  content?: { text: string }
}

export type SubappAiProfile = "analysis" | "coding-readonly" | "coding-workspace" | "coding-git" | "coding-networked" | "automation"

export interface SubappAiSession {
  installationId: string
  /** installation 内部名称；不允许指向主对话或其他 installation。 */
  name: string
  profile: SubappAiProfile
  /** 供 SDK / IPC 使用的 Subapp 作用域身份，不能拿它访问宿主 Conversation。 */
  sessionId: string
  /** 只在 Host 内部使用；不暴露给 Subapp renderer。 */
  conversationId: ConversationId
  storageFile: string
  /** 当前 Harness 实际注册工具；默认为空，绝不继承宿主 tools。 */
  toolNames: readonly string[]
  /** 后续 Host proxy 注册的唯一允许集合。 */
  allowedTools: readonly ScopedCodingTool[]
  contextSnapshot?: SubappContextSnapshot
}

export interface SubappAiSessionManagerOptions {
  dataRoot: string
  models?: Models | (() => Models)
}

type OpenSession = { session: SubappAiSession; host: HarnessHost }
const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

/** 独立 AI Session；绝不接收主 Harness、主 Conversation 或默认 Agent 工具。 */
export class SubappAiSessionManager {
  readonly #dataRoot: string
  readonly #models: Models | (() => Models)
  readonly #open = new Map<string, OpenSession>()

  constructor(options: SubappAiSessionManagerOptions) {
    this.#dataRoot = path.resolve(options.dataRoot)
    this.#models = options.models ?? createModels()
  }

  async saveContextSnapshot(installationId: string, snapshot: SubappContextSnapshot): Promise<void> {
    this.#assertInstallationId(installationId)
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(snapshot.id) || snapshot.source !== "user-selected-main-conversation") throw new Error("Subapp 上下文快照无效。")
    if (snapshot.content !== undefined && Buffer.byteLength(snapshot.content.text, "utf8") > 128 * 1024) throw new Error("Subapp 上下文快照超过 128 KiB。")
    const directory = path.join(this.#dataRoot, "installations", installationId, "ai", "snapshots")
    await mkdir(directory, { recursive: true })
    await writeFile(path.join(directory, `${snapshot.id}.json`), `${JSON.stringify(snapshot)}\n`, "utf8")
  }

  async readContextSnapshot(installationId: string, id: string): Promise<SubappContextSnapshot | undefined> {
    this.#assertInstallationId(installationId)
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Subapp 上下文快照 ID 无效。")
    return await readFile(path.join(this.#dataRoot, "installations", installationId, "ai", "snapshots", `${id}.json`), "utf8")
      .then(value => JSON.parse(value) as SubappContextSnapshot)
      .catch(error => (isMissing(error) ? undefined : Promise.reject(error)))
  }

  async openDefault(installationId: string, contextSnapshot?: SubappContextSnapshot): Promise<SubappAiSession> {
    return await this.openSession({ installationId, name: "default", profile: "analysis", contextSnapshot })
  }

  async openSession(input: { installationId: string; name: string; profile: SubappAiProfile; grantedCapabilities?: readonly SubappCapabilityName[]; contextSnapshot?: SubappContextSnapshot }): Promise<SubappAiSession> {
    this.#assertInstallationId(input.installationId)
    this.#assertSessionName(input.name)
    const key = `${input.installationId}:${input.name}`
    const existing = this.#open.get(key)
    if (existing !== undefined) return existing.session
    const storageFile = input.name === "default"
      ? path.join(this.#dataRoot, "installations", input.installationId, "ai", "session.sqlite")
      : path.join(this.#dataRoot, "installations", input.installationId, "ai", "sessions", `${input.name}.sqlite`)
    const storage = await createStorage({ kind: "file", file: storageFile })
    const registry = createPiRegistry()
    const host = await HarnessHost.open({ storage, registry, models: this.#models }, BACKGROUND_CONTEXT)
    const session: SubappAiSession = {
      installationId: input.installationId, name: input.name, profile: input.profile,
      sessionId: `subapp:${input.installationId}:${input.name}`, conversationId: host.root.id, storageFile,
      toolNames: registry.snapshot().tools().map(({ tool }) => tool.name),
      allowedTools: scopedCodingTools(input.profile, input.grantedCapabilities ?? []),
      ...(input.contextSnapshot === undefined ? {} : { contextSnapshot: input.contextSnapshot }),
    }
    this.#open.set(key, { session, host })
    return session
  }

  /** 真实独立 Harness run：只使用该 session 的 Conversation，绝不引用主 Harness。 */
  async runPrompt(input: { installationId: string; name: string; model: ModelRef; prompt: string; signal: AbortSignal }): Promise<{ output: string; chargedTokens: number }> {
    const opened = this.#open.get(`${input.installationId}:${input.name}`)
    if (opened === undefined) throw new Error("Subapp AI Session 尚未打开。")
    await opened.host.root.configure({ model: input.model }, BACKGROUND_CONTEXT)
    const abort = (): void => { void opened.host.root.abort(BACKGROUND_CONTEXT) }
    input.signal.addEventListener("abort", abort, { once: true })
    try {
      const submission = await opened.host.root.submit({ type: "input", content: input.prompt, whenBusy: "reject" }, BACKGROUND_CONTEXT)
      const settled = await submission.wait(BACKGROUND_CONTEXT)
      if (settled.status === "unanswered") throw new Error("Subapp AI 模型未产生回答；请检查独立模型配置与凭据。")
      const context = await opened.host.root.context(BACKGROUND_CONTEXT)
      const last = [...context.messages].reverse().find(message => (message as { role?: string }).role === "assistant") as { content?: unknown; usage?: { totalTokens?: unknown } } | undefined
      const output = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "")
      const chargedTokens = typeof last?.usage?.totalTokens === "number" && Number.isSafeInteger(last.usage.totalTokens) && last.usage.totalTokens >= 0 ? last.usage.totalTokens : 0
      return { output, chargedTokens }
    } finally { input.signal.removeEventListener("abort", abort) }
  }

  async closeSession(installationId: string, name: string): Promise<void> {
    const key = `${installationId}:${name}`
    const opened = this.#open.get(key)
    if (opened === undefined) return
    this.#open.delete(key)
    await opened.host.close(BACKGROUND_CONTEXT)
  }

  async closeInstallation(installationId: string): Promise<void> {
    await Promise.all([...this.#open.values()].filter(opened => opened.session.installationId === installationId).map(async opened => await this.closeSession(installationId, opened.session.name)))
  }

  async close(): Promise<void> {
    await Promise.all([...this.#open.values()].map(async opened => await this.closeSession(opened.session.installationId, opened.session.name)))
  }

  #assertSessionName(name: string): void {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error("Subapp AI Session 名称无效。")
  }

  #assertInstallationId(installationId: string): void {
    if (!installationIdPattern.test(installationId)) throw new Error("Subapp AI Session 需要受验证的 installationId。")
  }
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
