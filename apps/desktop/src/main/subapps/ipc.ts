import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron"
import type { SubappCapabilityName, SubappInstallConfirmation, SubappUpgradeConfirmation } from "@pi/shared-types"

import type { SubappPlatform } from "./platform.ts"

const reviewChannel = "pi:subapps:get-install-review"
const channel = "pi:subapps:confirm-install"
const upgradeChannel = "pi:subapps:confirm-upgrade"
const canRotateChannel = "pi:subapps:can-rotate-local-signing"
const rotateChannel = "pi:subapps:rotate-local-signing"
const listChannel = "pi:subapps:list-installations"
const renameChannel = "pi:subapps:rename-installation"
const setAiModelChannel = "pi:subapps:set-ai-model"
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
const clearCompletedJobsChannel = "pi:subapps:clear-completed-jobs"

/** 主窗口安装确认专用 IPC；Subapp Runtime 永远没有这个 channel 的 bridge。 */
export const registerSubappInstallIpc = (input: {
  platform: SubappPlatform
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean
}): (() => void) => {
  let rotating = false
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
  ipcMain.handle(upgradeChannel, async (event, request: unknown) => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的升级确认调用方。")
    if (!isUpgradeConfirmation(request)) throw new Error("升级确认参数无效。")
    return await input.platform.confirmUpgrade({ ...request, trustedSenderId: event.sender.id })
  })
  ipcMain.handle(canRotateChannel, event => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的签名密钥查询调用方。")
    return input.platform.canRotateLocalSigning()
  })
  ipcMain.handle(rotateChannel, async event => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的签名密钥轮换调用方。")
    if (!input.platform.canRotateLocalSigning() || rotating) throw new Error("签名密钥轮换不可用或正在进行。")
    const host = BrowserWindow.fromWebContents(event.sender)
    if (host === null) throw new Error("无法找到应用主窗口。")
    rotating = true
    try {
      const result = await dialog.showMessageBox(host, {
        type: "warning", title: "轮换本机签名密钥", message: "为之后构建的应用使用新的本机签名密钥？",
        detail: "已有应用仍使用原签名并可继续验证，旧公钥仍受信任；这不会撤销已泄露的密钥。相同版本的现有应用包不可覆盖，重新构建时需要增加版本号。",
        buttons: ["取消", "轮换密钥"], defaultId: 0, cancelId: 0, noLink: true,
      })
      if (result.response !== 1) return false
      await input.platform.rotateLocalSigning()
      return true
    } finally { rotating = false }
  })
  ipcMain.handle(listChannel, async event => {
    if (!input.isTrustedSender(event)) throw new Error("不受信任的 Subapp 列表调用方。")
    return await input.platform.listInstallations()
  })
  ipcMain.handle(renameChannel, async (event, installationId: unknown, name: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string" || typeof name !== "string") throw new Error("无效的 Subapp 重命名请求。")
    return await input.platform.renameInstallation(installationId, name)
  })
  ipcMain.handle(setAiModelChannel, async (event, installationId: unknown, modelId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string" || (modelId !== null && (typeof modelId !== "string" || modelId.length === 0 || modelId.length > 256 || modelId.trim() !== modelId))) throw new Error("无效的 Subapp 模型选择请求。")
    return await input.platform.setAiModel(installationId, modelId === null ? undefined : modelId as string)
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
    const installation = await input.platform.installations.get(installationId)
    if (installation === undefined) throw new Error("应用不存在。")
    if (installation.recovery !== undefined) {
      if (!installation.recovery.retryAllowed) throw new Error(installation.recovery.message)
      const host = BrowserWindow.fromWebContents(event.sender)
      if (host === null) throw new Error("无法找到应用主窗口。")
      const result = await dialog.showMessageBox(host, {
        type: "warning",
        title: "重试中断的应用升级",
        message: `重试 ${installation.packageId} v${installation.packageVersion}？`,
        detail: installation.recovery.message,
        buttons: ["取消", "重试当前版本"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      if (result.response !== 1) return false
      await input.platform.enableInstallation(installationId, installation)
    } else await input.platform.enableInstallation(installationId)
    return true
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
  ipcMain.handle(clearCompletedJobsChannel, async (event, installationId: unknown) => {
    if (!input.isTrustedSender(event) || typeof installationId !== "string") throw new Error("无效的 Subapp Job 清理请求。")
    return await input.platform.clearCompletedJobs(installationId)
  })
  return () => {
    ipcMain.removeHandler(reviewChannel)
    ipcMain.removeHandler(channel)
    ipcMain.removeHandler(upgradeChannel)
    ipcMain.removeHandler(canRotateChannel)
    ipcMain.removeHandler(rotateChannel)
    ipcMain.removeHandler(listChannel)
    ipcMain.removeHandler(renameChannel)
    ipcMain.removeHandler(setAiModelChannel)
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
    ipcMain.removeHandler(clearCompletedJobsChannel)
  }
}

const isConfirmation = (value: unknown): value is SubappInstallConfirmation =>
  typeof value === "object" && value !== null
  && typeof (value as { candidateId?: unknown }).candidateId === "string"
  && Array.isArray((value as { grantedCapabilities?: unknown }).grantedCapabilities)
  && (value as { grantedCapabilities: unknown[] }).grantedCapabilities.every(capability => typeof capability === "string")

const isUpgradeConfirmation = (value: unknown): value is SubappUpgradeConfirmation =>
  isConfirmation(value)
  && typeof (value as Partial<SubappUpgradeConfirmation>).installationId === "string"
  && typeof (value as Partial<SubappUpgradeConfirmation>).reviewToken === "string"
