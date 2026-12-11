import type { Models } from "@earendil-works/pi-ai"
import type { ModelRef } from "@earendil-works/pi-durable"
import type { SubappInstallation } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"
import type { SubappInstallationStore } from "./installation-store.ts"

/** 模型配置按安装实例隔离；只返回模型名称和 ID，不向应用暴露凭据。 */
export class SubappAiModels {
  constructor(private readonly installations: SubappInstallationStore, private readonly models: Models | (() => Models) | undefined, private readonly defaultModel: () => ModelRef | undefined) {}

  #registry(): Models | undefined { return typeof this.models === "function" ? this.models() : this.models }

  async list(installationId: string): Promise<{ models: readonly { id: string; name: string }[]; modelId?: string }> {
    const installation = await this.#installation(installationId)
    const fallback = this.defaultModel()
    const registry = this.#registry()
    const models = registry === undefined
      ? fallback === undefined ? [] : [{ id: fallback.modelId, name: fallback.modelId }]
      : registry.getModels(fallback?.provider ?? "gateway").map(model => ({ id: model.id, name: model.name }))
    const modelId = installation.aiModelId ?? fallback?.modelId
    return { models, ...(modelId === undefined ? {} : { modelId }) }
  }

  async resolve(installationId: string, requested?: string): Promise<ModelRef> {
    const installation = await this.#installation(installationId)
    const fallback = this.defaultModel()
    const modelId = requested ?? installation.aiModelId ?? fallback?.modelId
    if (modelId === undefined) throw new SubappPackageError("宿主未配置可用的 AI 模型。")
    const provider = fallback?.provider ?? "gateway"
    const registry = this.#registry()
    if (registry === undefined ? modelId !== fallback?.modelId : registry.getModel(provider, modelId) === undefined)
      throw new SubappPackageError("所选模型不在当前宿主模型目录中，请重新选择。")
    return { provider, modelId }
  }

  async set(installationId: string, modelId: string | undefined): Promise<SubappInstallation> {
    await this.#installation(installationId)
    if (modelId !== undefined) await this.resolve(installationId, modelId)
    return await this.installations.setAiModel(installationId, modelId)
  }

  async #installation(installationId: string): Promise<SubappInstallation> {
    const installation = await this.installations.get(installationId)
    if (installation === undefined || !installation.grant.capabilities.includes("ai.run")) throw new SubappPackageError("应用不存在或未获 ai.run 授权。")
    return installation
  }
}
