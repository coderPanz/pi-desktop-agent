/**
 * 模型集合：一个自建 gateway provider，走 Anthropic Messages 协议
 *
 * 这里只决定「有哪些模型、怎么鉴权」；
 * 「这条会话用哪个模型」由 `conversation.configure()` 决定
 */
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  InMemoryCredentialStore, // 内存凭证存储
  type Model,
  type Models, // 模型集合（读取侧）
  type MutableModels, // 多模型集合（可增删 provider）
} from "@earendil-works/pi-ai"
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy"

import { ConfigError } from "../errors.ts"

/** provider 标识 */
export const PROVIDER_ID = "gateway"

export const DEFAULT_BASE_URL = "https://api.anthropic.com"

/** 【未来云 tokenplan 网关】会校验客户端身份，非 Claude Code 的请求返回 403 "Unsupported coding client." */
const GATEWAY_HEADERS: Record<string, string> = {
  "user-agent": "claude-cli/2.1.309",
  "x-app": "cli",
}

const TOKENPLAN_HEADERS = {
  "user-agent": "claude-cli/2.1.75",
  "x-app": "cli",
  "anthropic-beta": "claude-code-20250219",
}

/** 网关配置 */
export type GatewayConfig = {
  readonly modelId: string
  readonly baseUrl: string
  readonly catalog?: "tokenplan"
}

export type GatewayModel = Model<"anthropic-messages">

// 与用户的 TokenPlan 扩展保持一致；仅在显式启用该目录时应用于网关。
const TOKENPLAN_MODELS: ReadonlyArray<{
  readonly id: string
  readonly name: string
  readonly maxTokens: number
  readonly adaptive?: boolean
}> = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", maxTokens: 128_000 },
  { id: "MiniMax-M4", name: "MiniMax-M4", maxTokens: 262_000 },
  { id: "gpt-5.6-luna", name: "Haiku", maxTokens: 128_000, adaptive: true },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", maxTokens: 128_000, adaptive: true },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", maxTokens: 128_000, adaptive: true },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", maxTokens: 128_000, adaptive: true },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", maxTokens: 128_000, adaptive: true },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", maxTokens: 943_000 },
]

/** 从环境变量读网关配置 */
export function gatewayConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const modelId = env.ANTHROPIC_MODEL?.trim() ?? ""
  if (modelId === "") throw new ConfigError("缺少 ANTHROPIC_MODEL：请在 .env 里填上网关支持的模型 id（参考 .env.example）。",)
  
  return {
    modelId,
    baseUrl: env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_BASE_URL,
    ...(env.PI_MODEL_CATALOG?.trim() === "tokenplan" ? { catalog: "tokenplan" as const } : {}),
  }
}

/** 建一个网关模型描述。改字段等于改成本/上限，谨慎。 */
export function createGatewayModel(config: GatewayConfig): GatewayModel {
  const entry = config.catalog === "tokenplan" ? TOKENPLAN_MODELS.find(model => model.id === config.modelId) : undefined
  return {
    id: config.modelId,
    name: entry?.name ?? (config.modelId === "deepseek-v4.1-flash" ? "DeepSeek V4.1 Flash" : config.modelId),
    api: "anthropic-messages",
    provider: PROVIDER_ID,
    baseUrl: config.baseUrl,
    // Anthropic Messages 支持传输图片；实际识图能力取决于配置的模型与网关。
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: entry === undefined ? 128_000 : 1_000_000,
    maxTokens: entry?.maxTokens ?? 32_000,
    headers: config.catalog === "tokenplan" ? TOKENPLAN_HEADERS : GATEWAY_HEADERS,
    ...(entry?.adaptive === true ? { compat: { forceAdaptiveThinking: true } } : {}),
    ...(entry?.id === "deepseek-v4.1-flash" ? {
      thinkingLevelMap: { minimal: null, low: null, medium: "medium", high: null, xhigh: null, max: null },
    } : {}),
  }
}

export function createGatewayModels(config: GatewayConfig): GatewayModel[] {
  const ids = config.catalog === "tokenplan"
    ? [config.modelId, ...TOKENPLAN_MODELS.map(model => model.id)]
    : [config.modelId]
  return [...new Set(ids)].map(modelId => createGatewayModel({ ...config, modelId }))
}

/**
 * 建一个只含 gateway provider 的模型集合。每次进程启动建一次，向下传递，不做模块级单例。
 * 凭证走 `envApiKeyAuth`：解析发生在每次请求，所以换 key 不必重建模型集合。
 */
export function createModelRegistry(config: GatewayConfig = gatewayConfigFromEnv()): MutableModels {
  const models = createModels({ credentials: new InMemoryCredentialStore() })

  models.setProvider(
    createProvider({
      id: PROVIDER_ID,
      name: "Coding Gateway",
      baseUrl: config.baseUrl,
      auth: { apiKey: envApiKeyAuth("Gateway API key", ["ANTHROPIC_API_KEY"]) },
      models: createGatewayModels(config),
      api: anthropicMessagesApi(),
    }),
  )

  return models
}

/**
 * 取第一个可用模型
*/
export async function pickModel(models: Models): Promise<Model<"anthropic-messages">> {
  const available = await models.getAvailable()
  const first = available[0]
  if (first === undefined) throw new ConfigError("没有可用模型：请设置 ANTHROPIC_API_KEY（凭证未解析到时 getAvailable() 返回空数组，不抛错）。",)
  return first as Model<"anthropic-messages">
}
