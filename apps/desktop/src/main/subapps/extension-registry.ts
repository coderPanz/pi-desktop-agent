import type { Registry, ToolRegistration } from "@earendil-works/pi-durable"
import type { SubappExtensionManifest, SubappGrant } from "@pi/shared-types"

import { createInstalledSubappExtensionProxy, type SubappToolRpc } from "./extension-proxy.ts"

/** 主 Harness Registry 的 installation 生命周期适配；disable / revoke 时同步移除 proxy。 */
export class SubappExtensionRegistry {
  readonly #installed = new Map<string, ReturnType<typeof createInstalledSubappExtensionProxy>>()

  constructor(private readonly registry: Registry<ToolRegistration>, private readonly rpc: SubappToolRpc) {}

  install(input: { packageId: string; installationId: string; extension?: SubappExtensionManifest; grant: SubappGrant }): void {
    this.uninstall(input.installationId)
    if (input.extension === undefined) return
    const extension = createInstalledSubappExtensionProxy({ ...input, extension: input.extension, rpc: this.rpc })
    if (extension === undefined) return
    this.registry.install(extension)
    this.#installed.set(input.installationId, extension)
  }

  uninstall(installationId: string): void {
    const extension = this.#installed.get(installationId)
    if (extension === undefined) return
    this.registry.uninstall(extension)
    this.#installed.delete(installationId)
  }

  close(): void { for (const installationId of this.#installed.keys()) this.uninstall(installationId) }
}
