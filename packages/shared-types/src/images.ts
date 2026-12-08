/** 图片以模型协议中的 base64 内容保存，并随会话历史一起恢复。 */
export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number]
export type ChatImage = { readonly type: "image"; readonly data: string; readonly mimeType: ImageMimeType }
export const MAX_CHAT_IMAGES = 4
export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_CHAT_IMAGES_BYTES = 10 * 1024 * 1024

export function isImageMimeType(value: unknown): value is ImageMimeType {
  return typeof value === "string" && (IMAGE_MIME_TYPES as readonly string[]).includes(value)
}

/** 历史记录来自磁盘，展示时也只接受已知图片格式。 */
export function contentImages(content: unknown): ChatImage[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((block): ChatImage[] => {
    if (typeof block !== "object" || block === null || Array.isArray(block)) return []
    const image = block as Record<string, unknown>
    if (image["type"] !== "image" || !isImageMimeType(image["mimeType"]) || typeof image["data"] !== "string" || image["data"] === "") return []
    return [{ type: "image", mimeType: image["mimeType"], data: image["data"] }]
  })
}

export function entryImages(entry: { readonly model?: readonly unknown[] }): ChatImage[] {
  return (entry.model ?? []).flatMap(message => {
    if (typeof message !== "object" || message === null || Array.isArray(message)) return []
    return contentImages((message as Record<string, unknown>)["content"])
  })
}

export function imageDataUrl(image: ChatImage): string {
  return `data:${image.mimeType};base64,${image.data}`
}
