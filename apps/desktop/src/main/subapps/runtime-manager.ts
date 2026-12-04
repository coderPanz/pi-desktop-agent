import type { SubappInstallation, SubappRuntimeStatus } from "@pi/shared-types"

import type { SubappInstallationStore } from "./installation-store.ts"
import { SubappPackageError } from "./package-store.ts"

export interface SubappRuntimeHandle {
  start(): Promise<void>
  stop(): Promise<void>
  /** UI Runtime 可显示任意 Web UI；Host 只控制可见性与边界，不读取 DOM 或页面状态。 */
  setUiVisible?(visible: boolean, bounds?: { x: number; y: number; width: number; height: number }): void | Promise<void>
  reloadUi?(): Promise<void>
}

/** M1 Runtime Adapter 的正式边界；后续实现只能创建 sandboxed UI / Service WebContents。 */
export interface SubappRuntimeFactory {
  create(installation: SubappInstallation): Promise<SubappRuntimeHandle>
}

/**
 * 管理 installation 生命周期，不允许 renderer 直接持有 Runtime 或自行修改 installation state。
 * 只依赖 Runtime Adapter，Electron 细节留在适配器中。
 */
export class SubappRuntimeManager {
  readonly #installations: SubappInstallationStore
  readonly #factory: SubappRuntimeFactory
  readonly #active = new Map<string, SubappRuntimeHandle>()
  readonly #status = new Map<string, SubappRuntimeStatus>()
  readonly #onStopped?: (installationId: string) => void

  constructor(input: { installations: SubappInstallationStore; factory: SubappRuntimeFactory; onStopped?: (installationId: string) => void }) {
    this.#installations = input.installations
    this.#factory = input.factory
    this.#onStopped = input.onStopped
  }

  status(installationId: string): SubappRuntimeStatus | undefined {
    return this.#status.get(installationId)
  }

  isCurrent(installationId: string, runtime: SubappRuntimeHandle): boolean {
    return this.#active.get(installationId) === runtime
  }

  async start(installationId: string): Promise<SubappRuntimeStatus> {
    const installation = await this.#installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    if (this.#active.has(installationId)) return this.#requiredStatus(installationId)
    if (installation.state !== "installed" && installation.state !== "disabled" && installation.state !== "failed")
      throw new SubappPackageError(`当前 installation 状态 ${installation.state} 不能启动。`)

    await this.#installations.transition(installationId, "starting")
    this.#status.set(installationId, { installationId, ui: "starting", service: "starting", updatedAt: Date.now() })
    let runtime: SubappRuntimeHandle | undefined
    try {
      runtime = await this.#factory.create(installation)
      await runtime.start()
      this.#active.set(installationId, runtime)
      await this.#installations.transition(installationId, "ready")
      const ready: SubappRuntimeStatus = { installationId, ui: "ready", service: "ready", updatedAt: Date.now() }
      this.#status.set(installationId, ready)
      return ready
    } catch (error) {
      this.#active.delete(installationId)
      await runtime?.stop().catch(() => {})
      await this.#installations.transition(installationId, "failed")
      const failed: SubappRuntimeStatus = {
        installationId,
        ui: "failed",
        service: "failed",
        updatedAt: Date.now(),
        error: { code: "runtime_start_failed", message: error instanceof Error ? error.message : String(error) },
      }
      this.#status.set(installationId, failed)
      throw error
    }
  }

  /** Runtime Adapter 检测到 Service 崩溃时调用；先移除可调用 proxy，再把 installation 收敛为 failed。 */
  async fail(installationId: string, message: string, expected?: SubappRuntimeHandle): Promise<void> {
    const runtime = this.#active.get(installationId)
    if (expected !== undefined && runtime !== expected) return
    if (runtime !== undefined) {
      this.#active.delete(installationId)
      await runtime.stop()
    }
    const installation = await this.#installations.get(installationId)
    if (installation === undefined) return
    if (installation.state !== "failed") await this.#installations.transition(installationId, "failed")
    this.#status.set(installationId, { installationId, ui: "failed", service: "failed", updatedAt: Date.now(), error: { code: "runtime_crashed", message } })
    this.#onStopped?.(installationId)
  }

  async showUi(installationId: string, bounds: { x: number; y: number; width: number; height: number }, canRestart?: () => boolean): Promise<void> {
    const runtime = this.#active.get(installationId)
    if (runtime === undefined) throw new SubappPackageError("Subapp Runtime 未运行。")
    if (runtime.setUiVisible === undefined) throw new SubappPackageError("当前 Runtime 不支持 UI View。")
    try {
      await runtime.setUiVisible(true, bounds)
    } catch (error) {
      // WebContentsView 可能已被 Chromium 销毁；仅在旧 Runtime 仍有效且 Service 未崩溃时重建。
      if (this.#active.get(installationId) !== runtime || canRestart?.() === false) throw error
      this.#active.delete(installationId)
      try {
        await runtime.stop().catch(() => {})
        const installation = await this.#installations.get(installationId)
        if (installation === undefined) throw new SubappPackageError("installation 不存在。")
        if (installation.state === "ready") await this.#installations.transition(installationId, "disabled")
        await this.start(installationId)
      }
      catch (restartError) {
        // 退出重建时，即使 installation 状态写入失败，调度器也不能继续把该 Runtime 当作可用。
        this.#status.set(installationId, {
          installationId, ui: "failed", service: "failed", updatedAt: Date.now(),
          error: { code: "runtime_start_failed", message: restartError instanceof Error ? restartError.message : String(restartError) },
        })
        const installation = await this.#installations.get(installationId).catch(() => undefined)
        if (installation !== undefined && installation.state !== "failed" && installation.state !== "removing")
          await this.#installations.transition(installationId, "failed").catch(() => {})
        this.#onStopped?.(installationId)
        throw restartError
      }
      const restarted = this.#active.get(installationId)
      if (restarted?.setUiVisible === undefined) throw new SubappPackageError("重建后 Runtime 不支持 UI View。")
      await restarted.setUiVisible(true, bounds)
    }
  }

  async resizeUi(installationId: string, bounds: { x: number; y: number; width: number; height: number }): Promise<void> {
    const runtime = this.#active.get(installationId)
    if (runtime === undefined || runtime.setUiVisible === undefined) return
    await runtime.setUiVisible(true, bounds)
  }

  hideUi(installationId: string): void {
    this.#active.get(installationId)?.setUiVisible?.(false)
  }

  async reloadUi(installationId: string): Promise<void> {
    const runtime = this.#active.get(installationId)
    if (runtime !== undefined) await runtime.reloadUi?.()
  }

  async disable(installationId: string): Promise<void> {
    const runtime = this.#active.get(installationId)
    if (runtime !== undefined) {
      this.#active.delete(installationId)
      await runtime.stop()
    }
    const installation = await this.#installations.get(installationId)
    if (installation === undefined) throw new SubappPackageError("installation 不存在。")
    if (installation.state !== "disabled") await this.#installations.transition(installationId, "disabled")
    this.#status.set(installationId, { installationId, ui: "stopped", service: "stopped", updatedAt: Date.now() })
    this.#onStopped?.(installationId)
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#active.entries()].map(async ([installationId, runtime]) => {
      this.#active.delete(installationId)
      await runtime.stop()
      // 正常退出只停止进程，不代表用户停用；保留 ready 供下次启动恢复。
      this.#status.set(installationId, { installationId, ui: "stopped", service: "stopped", updatedAt: Date.now() })
      this.#onStopped?.(installationId)
    }))
  }

  #requiredStatus(installationId: string): SubappRuntimeStatus {
    const status = this.#status.get(installationId)
    if (status === undefined) throw new SubappPackageError("活跃 Runtime 缺少状态。")
    return status
  }
}
