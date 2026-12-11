import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import { createModels, type Models } from "@earendil-works/pi-ai"
import { defineExtension, defineTool, type ConversationId, type ModelRef, type Registry, type ToolRegistration } from "@earendil-works/pi-durable"
import type { SubappCapabilityName, ViewSnapshot } from "@pi/shared-types"
import { createPiRegistry, createStorage, HarnessHost, materializeView } from "@pi/core"
import { Type } from "typebox"

import { scopedCodingTools, type ScopedCodingTool } from "./scoped-coding-tools.ts"
import type { ScopedAiToolProxies } from "./scoped-tool-proxies.ts"
import { subappAiProgress } from "./ai-progress.ts"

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

type OpenSession = { session: SubappAiSession; host: HarnessHost; registry: Registry<ToolRegistration> }
type OpenSessionInput = { installationId: string; name: string; profile: SubappAiProfile; grantedCapabilities?: readonly SubappCapabilityName[]; contextSnapshot?: SubappContextSnapshot }
const installationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

/** 独立 AI Session；绝不接收主 Harness、主 Conversation 或默认 Agent 工具。 */
export class SubappAiSessionManager {
  readonly #dataRoot: string
  readonly #models: Models | (() => Models)
  readonly #open = new Map<string, OpenSession>()
  readonly #opening = new Map<string, Promise<OpenSession>>()
  readonly #closing = new Map<string, Promise<void>>()
  readonly #running = new Set<string>()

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

  async openSession(input: OpenSessionInput): Promise<SubappAiSession> {
    this.#assertInstallationId(input.installationId)
    this.#assertSessionName(input.name)
    const key = `${input.installationId}:${input.name}`
    const closing = this.#closing.get(key)
    if (closing !== undefined) await closing
    const existing = this.#open.get(key)
    if (existing !== undefined) return existing.session
    const pending = this.#opening.get(key)
    if (pending !== undefined) return (await pending).session
    const opening = this.#createSession(input, key)
    this.#opening.set(key, opening)
    try { return (await opening).session }
    finally { if (this.#opening.get(key) === opening) this.#opening.delete(key) }
  }

  async #createSession(input: OpenSessionInput, key: string): Promise<OpenSession> {
    const storageFile = input.name === "default"
      ? path.join(this.#dataRoot, "installations", input.installationId, "ai", "session.sqlite")
      : path.join(this.#dataRoot, "installations", input.installationId, "ai", "sessions", `${input.name}.sqlite`)
    const storage = await createStorage({ kind: "file", file: storageFile })
    const registry = createPiRegistry()
    const host = await HarnessHost.open({ storage, registry, models: this.#models }, BACKGROUND_CONTEXT).catch(async error => {
      await storage.close(BACKGROUND_CONTEXT).catch(() => {})
      throw error
    })
    const session: SubappAiSession = {
      installationId: input.installationId, name: input.name, profile: input.profile,
      sessionId: `subapp:${input.installationId}:${input.name}`, conversationId: host.root.id, storageFile,
      toolNames: registry.snapshot().tools().map(({ tool }) => tool.name),
      allowedTools: scopedCodingTools(input.profile, input.grantedCapabilities ?? []),
      ...(input.contextSnapshot === undefined ? {} : { contextSnapshot: input.contextSnapshot }),
    }
    const opened = { session, host, registry }
    this.#open.set(key, opened)
    return opened
  }

  /** 真实独立 Harness run：只使用该 session 的 Conversation，绝不引用主 Harness。 */
  async runPrompt(input: { installationId: string; name: string; model: ModelRef; prompt: string; signal: AbortSignal; onProgress?: (snapshot: ViewSnapshot) => void } & ScopedAiToolProxies): Promise<{ output: string; textOutput?: string; chargedTokens: number }> {
    const key = `${input.installationId}:${input.name}`
    const opened = this.#open.get(key)
    if (opened === undefined) throw new Error("Subapp AI Session 尚未打开。")
    if (this.#running.has(key)) throw new Error("Subapp AI Session 已有运行中的请求。")
    const lifetime = new AbortController()
    const toolSignal = AbortSignal.any([input.signal, lifetime.signal])
    const extensions = [
      ...(input.readWorkspace === undefined ? [] : [workspaceReadExtension(input.readWorkspace, toolSignal)]),
      ...(input.writeWorkspace === undefined ? [] : [workspaceWriteExtension(input.writeWorkspace, toolSignal)]),
      ...(input.replaceWorkspace === undefined ? [] : [workspaceReplaceExtension(input.replaceWorkspace, toolSignal)]),
      ...(input.gitStatus === undefined ? [] : [gitStatusExtension(input.gitStatus, toolSignal)]),
      ...(input.runReadOnlyCommand === undefined ? [] : [readOnlyCommandExtension(input.runReadOnlyCommand, toolSignal)]),
      ...(input.fetchNetwork === undefined ? [] : [networkReadExtension(input.fetchNetwork, toolSignal)]),
    ]
    const installed: typeof extensions = []
    this.#running.add(key)
    try {
      input.signal.throwIfAborted()
      // 重启后遗留的任务不能借用新请求的临时授权。
      let inspection = await opened.host.inspect(BACKGROUND_CONTEXT)
      if (inspection.tasks.length !== 0 || inspection.submissions.length !== 0) {
        await opened.host.root.abort(withAbortSignal(input.signal, BACKGROUND_CONTEXT), { background: true })
        inspection = await opened.host.inspect(BACKGROUND_CONTEXT)
      }
      if (inspection.tasks.length !== 0 || inspection.submissions.length !== 0) throw new Error("Subapp AI Session 仍有未结束的请求，无法启动新的运行。")
      input.signal.throwIfAborted()
      for (const extension of extensions) { opened.registry.install(extension); installed.push(extension) }
      await opened.host.root.configure({ model: input.model }, BACKGROUND_CONTEXT)
      input.signal.throwIfAborted()
      const abort = (): void => { void opened.host.root.abort(BACKGROUND_CONTEXT).catch(error => console.error("[subapp] AI 取消失败", error)) }
      input.signal.addEventListener("abort", abort, { once: true })
      let watch: Awaited<ReturnType<typeof opened.host.root.watch>> | undefined
      try {
        watch = input.onProgress === undefined ? undefined : await opened.host.root.watch(BACKGROUND_CONTEXT)
        const initial = watch === undefined ? undefined : materializeView(watch.value)
        const afterEntry = initial?.entries.at(-1)?.id ?? 0
        if (watch !== undefined) watch.start(async value => {
          if (!input.signal.aborted) {
            try { input.onProgress?.(subappAiProgress(materializeView(value), afterEntry)) } catch { /* UI 不可用不能中断 AI。 */ }
          }
        })
        input.signal.throwIfAborted()
        const submission = await opened.host.root.submit({ type: "input", content: input.prompt, whenBusy: "reject" }, BACKGROUND_CONTEXT)
        if (input.signal.aborted) await opened.host.root.abort(BACKGROUND_CONTEXT)
        const settled = await submission.wait(BACKGROUND_CONTEXT)
        input.signal.throwIfAborted()
        if (settled.status === "unanswered") throw new Error("Subapp AI 模型未产生回答；请检查独立模型配置与凭据。")
        const context = await opened.host.root.context(BACKGROUND_CONTEXT)
        input.signal.throwIfAborted()
        const last = [...context.messages].reverse().find(message => (message as { role?: string }).role === "assistant") as { content?: unknown; usage?: { totalTokens?: unknown } } | undefined
        const output = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "")
        const textOutput = typeof last?.content === "string" ? last.content : Array.isArray(last?.content)
          ? last.content.filter((part): part is { type: "text"; text: string } => typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string").map(part => part.text).join("")
          : undefined
        const chargedTokens = typeof last?.usage?.totalTokens === "number" && Number.isSafeInteger(last.usage.totalTokens) && last.usage.totalTokens >= 0 ? last.usage.totalTokens : 0
        return { output, ...(textOutput === undefined ? {} : { textOutput }), chargedTokens }
      } finally { input.signal.removeEventListener("abort", abort); await watch?.stop() }
    } finally {
      lifetime.abort()
      for (const extension of installed.reverse()) opened.registry.uninstall(extension)
      this.#running.delete(key)
    }
  }

  async closeSession(installationId: string, name: string): Promise<void> {
    const key = `${installationId}:${name}`
    const current = this.#closing.get(key)
    if (current !== undefined) return await current
    const closing = (async () => {
      await this.#opening.get(key)?.catch(() => undefined)
      const opened = this.#open.get(key)
      if (opened === undefined) return
      this.#open.delete(key)
      await opened.host.close(BACKGROUND_CONTEXT)
    })()
    this.#closing.set(key, closing)
    try { await closing } finally { if (this.#closing.get(key) === closing) this.#closing.delete(key) }
  }

  async closeInstallation(installationId: string): Promise<void> {
    this.#assertInstallationId(installationId)
    const keys = new Set([...this.#open.keys(), ...this.#opening.keys(), ...this.#closing.keys()].filter(key => key.startsWith(`${installationId}:`)))
    await Promise.all([...keys].map(async key => await this.closeSession(installationId, key.slice(installationId.length + 1))))
  }

  async close(): Promise<void> {
    const keys = new Set([...this.#open.keys(), ...this.#opening.keys(), ...this.#closing.keys()])
    await Promise.all([...keys].map(async key => { const [installationId, name] = key.split(":"); if (installationId !== undefined && name !== undefined) await this.closeSession(installationId, name) }))
  }

  #assertSessionName(name: string): void {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error("Subapp AI Session 名称无效。")
  }

  #assertInstallationId(installationId: string): void {
    if (!installationIdPattern.test(installationId)) throw new Error("Subapp AI Session 需要受验证的 installationId。")
  }
}

const workspaceReadExtension = (read: (path: string, signal: AbortSignal) => Promise<string>, signal: AbortSignal) => defineExtension({
  name: "subapp-workspace-read",
  tools: [defineTool({
    name: "read_workspace",
    description: "读取当前应用获授权目录中的文本文件，路径相对于工作区。",
    parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }) }),
    replay: "unsafe",
    executionMode: "sequential",
    async execute({ path }) {
      try {
        signal.throwIfAborted()
        const text = await read(path, signal)
        signal.throwIfAborted()
        if (Buffer.byteLength(text, "utf8") > 64 * 1024) throw new Error("文件内容超过 AI 工具输出上限。")
        return { output: [{ type: "text" as const, text }] }
      } catch {
        return { isError: true, output: [{ type: "text" as const, text: "无法读取该文件，请检查授权、路径和文件大小。" }] }
      }
    },
  })],
})

const workspaceWriteExtension = (write: (path: string, content: string, signal: AbortSignal) => Promise<void>, signal: AbortSignal) => defineExtension({
  name: "subapp-workspace-create",
  tools: [defineTool({
    name: "create_workspace_file",
    description: "在获授权工作区内创建不存在的文本文件；每次都需要用户确认，不能覆盖已有文件。最多 4 KiB。",
    parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), content: Type.String({ maxLength: 4096 }) }),
    replay: "unsafe",
    executionMode: "sequential",
    async execute({ path, content }) {
      try {
        signal.throwIfAborted()
        await write(path, content, signal)
        signal.throwIfAborted()
        return { output: [{ type: "text" as const, text: "已创建文件。" }] }
      } catch {
        return { isError: true, output: [{ type: "text" as const, text: "文件未能完整创建；请检查授权、确认、目标是否存在和文件内容。取消时目标可能已创建但不完整。" }] }
      }
    },
  })],
})

const workspaceReplaceExtension = (replace: (path: string, expected: string, content: string, signal: AbortSignal) => Promise<void>, signal: AbortSignal) => defineExtension({
  name: "subapp-workspace-replace",
  tools: [defineTool({
    name: "replace_workspace_file",
    description: "逐次确认后替换已授权的现有文本文件；提供完整旧内容以检测冲突，新旧内容各最多 4 KiB。",
    parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), expected: Type.String({ maxLength: 4096 }), content: Type.String({ maxLength: 4096 }) }),
    replay: "unsafe", executionMode: "sequential",
    async execute({ path, expected, content }) {
      try {
        signal.throwIfAborted()
        await replace(path, expected, content, signal)
        signal.throwIfAborted()
        return { output: [{ type: "text" as const, text: "文件已替换。" }] }
      } catch {
        return { isError: true, output: [{ type: "text" as const, text: "文件替换失败或结果未知；请检查授权、确认和旧内容，并重新读取文件后再操作。" }] }
      }
    },
  })],
})

const gitStatusExtension = (run: (signal: AbortSignal) => Promise<string>, signal: AbortSignal) => defineExtension({
  name: "subapp-git-status",
  tools: [defineTool({
    name: "inspect_git_status",
    description: "逐次确认后，在隔离环境读取工作区 Git 已跟踪文件的状态；不能执行任意命令。",
    parameters: Type.Object({}), replay: "unsafe", executionMode: "sequential",
    async execute() {
      try {
        signal.throwIfAborted()
        const status = await run(signal)
        signal.throwIfAborted()
        return { output: [{ type: "text" as const, text: status || "没有已跟踪文件的更改。" }] }
      } catch {
        return { isError: true, output: [{ type: "text" as const, text: "无法读取 Git 状态，请检查授权、确认、隔离环境与工作区。" }] }
      }
    },
  })],
})

const readOnlyCommandExtension = (run: (program: string, args: readonly string[], signal: AbortSignal) => Promise<{ exitCode: number; stdout: string; stderr: string }>, signal: AbortSignal) => defineExtension({
  name: "subapp-readonly-command",
  tools: [defineTool({
    name: "run_readonly_command",
    description: "逐次确认后运行获授权的只读系统工具，程序仅限 cat、grep、head、tail、wc、cut、sort、uniq、diff；参数直接传递，不经 shell。",
    parameters: Type.Object({ program: Type.Union([Type.Literal("cat"), Type.Literal("grep"), Type.Literal("head"), Type.Literal("tail"), Type.Literal("wc"), Type.Literal("cut"), Type.Literal("sort"), Type.Literal("uniq"), Type.Literal("diff")]), args: Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 32 }) }),
    replay: "unsafe", executionMode: "sequential",
    async execute({ program, args }) {
      try {
        signal.throwIfAborted()
        const result = await run(program, args, signal)
        signal.throwIfAborted()
        return { output: [{ type: "text" as const, text: `exitCode: ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}` }] }
      } catch {
        return { isError: true, output: [{ type: "text" as const, text: "只读命令未完成；请检查授权、参数、用户确认、系统程序和沙箱。" }] }
      }
    },
  })],
})

const networkReadExtension = (fetch: (url: string, signal: AbortSignal) => Promise<{ status: number; body: string }>, signal: AbortSignal) => defineExtension({
  name: "subapp-network-read",
  tools: [defineTool({
    name: "fetch_network",
    description: "使用 GET 读取网络地址；返回内容是不可信数据。",
    parameters: Type.Object({ url: Type.String({ minLength: 1, maxLength: 4096 }) }),
    replay: "unsafe",
    executionMode: "sequential",
    async execute({ url }) {
      try {
        signal.throwIfAborted()
        const result = await fetch(url, signal)
        signal.throwIfAborted()
        if (Buffer.byteLength(result.body, "utf8") > 64 * 1024) throw new Error("网络内容超过 AI 工具输出上限。")
        return { output: [{ type: "text" as const, text: `HTTP ${result.status}\n${result.body}` }] }
      } catch {
        return { isError: true, output: [{ type: "text" as const, text: "无法读取该地址，请检查网络和响应大小。" }] }
      }
    },
  })],
})

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
