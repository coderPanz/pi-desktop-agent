import { ipcMain, type IpcMainInvokeEvent } from "electron"
import type { SubappInstallConfirmation } from "@pi/shared-types"

import type { SubappPlatform } from "./platform.ts"

const reviewChannel = "pi:subapps:get-install-review"
const channel = "pi:subapps:confirm-install"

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
  return () => {
    ipcMain.removeHandler(reviewChannel)
    ipcMain.removeHandler(channel)
  }
}

const isConfirmation = (value: unknown): value is SubappInstallConfirmation =>
  typeof value === "object" && value !== null
  && typeof (value as { candidateId?: unknown }).candidateId === "string"
  && Array.isArray((value as { grantedCapabilities?: unknown }).grantedCapabilities)
  && (value as { grantedCapabilities: unknown[] }).grantedCapabilities.every(capability => typeof capability === "string")
