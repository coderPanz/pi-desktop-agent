import { IpcError, isImageMimeType, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGES, MAX_CHAT_IMAGES_BYTES } from "@pi/shared-types"
import type { ChatImage } from "@pi/shared-types"
import type { UserInput } from "@earendil-works/pi-durable"

/** 在持久化或调用模型之前校验来自渲染进程的图片。 */
export function parseChatInput(input: Readonly<Record<string, unknown>>): UserInput {
  const text = input["text"]
  if (typeof text !== "string") throw new IpcError("INVALID_ARGUMENT", "text 必须是字符串。")
  const rawImages = input["images"]
  if (rawImages !== undefined && !Array.isArray(rawImages)) throw new IpcError("INVALID_ARGUMENT", "图片格式不正确。")
  const images: ChatImage[] = []
  let totalBytes = 0
  if (Array.isArray(rawImages)) {
    if (rawImages.length > MAX_CHAT_IMAGES) throw new IpcError("INVALID_ARGUMENT", `一次最多发送 ${MAX_CHAT_IMAGES} 张图片。`)
    for (const raw of rawImages) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new IpcError("INVALID_ARGUMENT", "图片格式不正确。")
      const image = raw as Record<string, unknown>
      const mimeType = image["mimeType"]
      const data = image["data"]
      if (image["type"] !== "image" || !isImageMimeType(mimeType) || typeof data !== "string" || data.length === 0 || data.length > Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
        throw new IpcError("INVALID_ARGUMENT", "图片格式不支持或单张超过 5 MB。")
      }
      const bytes = Buffer.from(data, "base64")
      if (bytes.length === 0 || bytes.length > MAX_CHAT_IMAGE_BYTES || bytes.toString("base64") !== data || !matchesImageType(bytes, mimeType)) {
        throw new IpcError("INVALID_ARGUMENT", "图片内容无效或与图片格式不一致。")
      }
      totalBytes += bytes.length
      if (totalBytes > MAX_CHAT_IMAGES_BYTES) throw new IpcError("INVALID_ARGUMENT", "图片总大小不能超过 10 MB。")
      images.push({ type: "image", mimeType, data })
    }
  }
  if (text.trim() === "" && images.length === 0) throw new IpcError("INVALID_ARGUMENT", "请输入消息或添加图片。")
  if (images.length === 0) return text
  return [...(text.trim() === "" ? [] : [{ type: "text" as const, text }]), ...images]
}

function matchesImageType(bytes: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case "image/png": return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    case "image/jpeg": return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case "image/gif": return ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))
    case "image/webp": return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP"
    default: return false
  }
}
