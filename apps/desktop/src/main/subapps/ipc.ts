import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron"
import type { SubappCapabilityName, SubappInstallConfirmation } from "@pi/shared-types"

import type { SubappPlatform } from "./platform.ts"

const reviewChannel = "pi:subapps:get-install-review"
const channel = "pi:subapps:confirm-install"
const listChannel = "pi:subapps:list-installations"
const openUiChannel = "pi:subapps:open-ui"
const closeUiChannel = "pi:subapps:close-ui"
const closeActiveUiChannel = "pi:subapps:close-active-ui"
const reloadUiChannel = "pi:subapps:reload-ui"
const setSidebarCollapsedChannel = "pi:subapps:set-sidebar-collapsed"
const disableChannel = "pi:subapps:disable"
const enableChannel = "pi:subapps:enable"
const uninstallChannel = "pi:subapps:uninstall"
const revokeCapabilitiesChannel = "pi:subapps:revoke-capabilities"
const diagnosticsChannel = "pi:subapps:list-diagnostics"
const listJobsChannel = "pi:subapps:list-jobs"
const cancelJobChannel = "pi:subapps:cancel-job"

/** 主窗口安装确认专用 IPC；Subapp Runtime 永远没有这个 channel 的 bridge。 */
export const registerSubappInstallIpc = (input: {
  platform: SubappPlatform
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean
}): (() => void) => {
  ipcMain.handle(reviewChannel, (event, candidateId: unknown) => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的安装候选读取调用方。")
    if (typeof candidateId !== "string") throw new Error("安装候选 ID 无效。")
    return input.platform.getInstallReview({ candidateId, trustedSenderId: event.sender.id })
  })
  ipcMain.handle(channel, async (event, request: unknown) => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的安装确认调用方。")
    if (!isConfirmation(request)) throw new Error("安装确认参数无效。")
    return await input.platform.confirmInstall({
      candidateId: request.candidateId,
      grantedCapabilities: request.grantedCapabilities,
      trustedSenderId: event.sender.id,
    })
  })
  ipcMain.handle(listChannel, async event => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的 Subapp 列表调用方。")
    return await input.platform.listInstallations()
  })
  ipcMain.handle(openUiChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp UI 打开请求。")
    await input.platform.openUi(installationId)
  })
  ipcMain.handle(closeUiChannel, (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp UI 关闭请求。")
    input.platform.closeUi(installationId)
  })
  ipcMain.handle(closeActiveUiChannel, event => {
    if (!input.isTrustedSender(event)) throw new Error("无效的 Subapp UI 关闭请求。")
    input.platform.closeActiveUi()
  })
  ipcMain.handle(reloadUiChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp UI 刷新请求。")
    await input.platform.reloadUi(installationId)
  })
  ipcMain.handle(setSidebarCollapsedChannel, (event, collapsed: unknown) => {
    if (!input.isTrustedSender(event) || typeof collapsed !== "boolean") throw new Error("无效的 Host 侧栏布局请求。")
    return input.platform.setWorkspaceSidebarCollapsed(collapsed)
  })
  ipcMain.handle(disableChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp 停用请求。")
    await input.platform.disableInstallation(installationId)
  })
  ipcMain.handle(enableChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp 启用请求。")
    await input.platform.enableInstallation(installationId)
  })
  ipcMain.handle(uninstallChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp 卸载请求。")
    const installation = await input.platform.installations.get(installationId)
    if (installation === undefined) throw new Error("应用不存在。")
    const host = BrowserWindow.fromWebContents(event.sender)
    if (host === null) throw new Error("无法找到应用主窗口。")
    const result = await dialog.showMessageBox(host, {
      type: "warning",
      title: "卸载应用",
      message: `确定卸载 ${installation.packageId} v${installation.packageVersion}？`,
      detail: "卸载将永久删除此应用的本地数据、后台任务和登录状态，无法恢复。",
      buttons: ["取消", "确认卸载"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (result.response !== 1) return false
    await input.platform.uninstallInstallation(installationId)
    return true
  })
  ipcMain.handle(revokeCapabilitiesChannel, async (event, installationId: unknown, capabilities: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string" || !Array.isArray(capabilities) || !capabilities.every(value => typeof value === "string")) throw new Error("无效的 Subapp 权限撤销请求。")
    return await input.platform.revokeCapabilities(installationId, capabilities as SubappCapabilityName[])
  })
  ipcMain.handle(diagnosticsChannel, async (event, kind: unknown, installationId: unknown) => {
    if (!input.isTrustedSender(event) || (kind !== "sdk" && kind !== "jobs") || (installationId !== undefined && typeof installationId !== "string")) throw new Error("无效的 Subapp 诊断读取请求。")
    return await input.platform.listDiagnostics({ kind, installationId })
  })
  ipcMain.handle(listJobsChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || (installationId !== undefined && typeof installationId !== "string")) throw new Error("无效的 Subapp Job 列表请求。")
    return await input.platform.listJobs(installationId)
  })
  ipcMain.handle(cancelJobChannel, async (event, jobId: unknown) => {
    if (!input.isTrustedSender(event) || typeof jobId !== "string") throw new Error("无效的 Subapp Job 取消请求。")
    await input.platform.cancelJob(jobId)
  })
  return () => {
    ipcMain.removeHandler(reviewChannel)
    ipcMain.removeHandler(channel)
    ipcMain.removeHandler(listChannel)
    ipcMain.removeHandler(openUiChannel)
    ipcMain.removeHandler(closeUiChannel)
    ipcMain.removeHandler(closeActiveUiChannel)
    ipcMain.removeHandler(reloadUiChannel)
    ipcMain.removeHandler(setSidebarCollapsedChannel)
    ipcMain.removeHandler(disableChannel)
    ipcMain.removeHandler(enableChannel)
    ipcMain.removeHandler(uninstallChannel)
    ipcMain.removeHandler(revokeCapabilitiesChannel)
    ipcMain.removeHandler(diagnosticsChannel)
    ipcMain.removeHandler(listJobsChannel)
    ipcMain.removeHandler(cancelJobChannel)
  }
}

const isConfirmation = (value: unknown): value is SubappInstallConfirmation =>
  typeof value === "object" && value !== null
  && typeof (value as { candidateId?: unknown }).candidateId === "string"
  && Array.isArray((value as { grantedCapabilities?: unknown }).grantedCapabilities)
  && (value as { grantedCapabilities: unknown[] }).grantedCapabilities.every(capability => typeof capability === "string")
