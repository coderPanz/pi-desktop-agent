/** Enter 发送（包括粘贴的图片），Shift+Enter 换行。 */
import { useRef, useState } from "react"
import type { ClipboardEvent } from "react"
import { imageDataUrl, isImageMimeType, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGES, MAX_CHAT_IMAGES_BYTES } from "@pi/shared-types"
import type { ChatImage, ImageMimeType, ModelSettingsView, ModelThinkingLevel } from "@pi/shared-types"

import { Icon } from "./Icon.tsx"
import { ModelPicker } from "./ModelPicker.tsx"

export type ComposerProps = {
  readonly disabled: boolean
  readonly running: boolean
  readonly modelOptions: ModelSettingsView["models"]
  readonly modelId: string | undefined
  readonly thinkingLevel: ModelThinkingLevel
  readonly modelDisabled: boolean
  readonly onModelChange: (modelId: string) => Promise<boolean>
  readonly onThinkingChange: (level: ModelThinkingLevel) => Promise<boolean>
  readonly onSend: (text: string, images: readonly ChatImage[]) => Promise<boolean>
  readonly onAbort: () => void
}

type ImageRead = { readonly image: ChatImage } | { readonly error: string }
type DraftImage = { readonly id: string; readonly size: number; readonly result: Promise<ImageRead>; readonly preview?: ChatImage; readonly error?: string }

export function Composer({ disabled, running, modelOptions, modelId, thinkingLevel, modelDisabled, onModelChange, onThinkingChange, onSend, onAbort }: ComposerProps) {
  const [draft, setDraft] = useState("")
  const [images, setImages] = useState<readonly DraftImage[]>([])
  const imageRef = useRef<readonly DraftImage[]>([])
  const sendingRef = useRef(false)
  const [sending, setSending] = useState(false)
  const [imageError, setImageError] = useState<string | undefined>()

  const updateImages = (next: readonly DraftImage[]): void => {
    imageRef.current = next
    setImages(next)
  }

  const paste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(event.clipboardData.items)
      .filter(item => item.kind === "file" && item.type.startsWith("image/"))
      .map(item => item.getAsFile())
      .filter((file): file is File => file !== null)
    if (files.length === 0) return
    // 有纯文本时保留浏览器的文字粘贴行为；图片单独加入草稿。
    if (!event.clipboardData.types.includes("text/plain")) event.preventDefault()
    if (sendingRef.current || disabled) return
    if (imageRef.current.length + files.length > MAX_CHAT_IMAGES) {
      setImageError(`一次最多添加 ${MAX_CHAT_IMAGES} 张图片。`)
      return
    }
    if (files.some(file => !isImageMimeType(file.type))) {
      setImageError("仅支持 PNG、JPEG、GIF 和 WebP 图片。")
      return
    }
    if (files.some(file => file.size === 0 || file.size > MAX_CHAT_IMAGE_BYTES)) {
      setImageError("图片不能为空，单张不能超过 5 MB。")
      return
    }
    if (imageRef.current.reduce((sum, image) => sum + image.size, 0) + files.reduce((sum, file) => sum + file.size, 0) > MAX_CHAT_IMAGES_BYTES) {
      setImageError("图片总大小不能超过 10 MB。")
      return
    }
    setImageError(undefined)
    const additions = files.map(file => {
      const id = crypto.randomUUID()
      const result = readImage(file, file.type as ImageMimeType)
      void result.then(read => {
        updateImages(imageRef.current.map(image => image.id !== id ? image : "image" in read ? { ...image, preview: read.image } : { ...image, error: read.error }))
      })
      return { id, size: file.size, result }
    })
    updateImages([...imageRef.current, ...additions])
  }

  const send = async (): Promise<void> => {
    const text = draft.trim()
    const attachments = imageRef.current
    if ((text === "" && attachments.length === 0) || disabled || sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    try {
      const results = await Promise.all(attachments.map(image => image.result))
      const failed = results.find(result => "error" in result)
      if (failed !== undefined && "error" in failed) {
        setImageError(failed.error)
        return
      }
      const ready = results.flatMap(result => "image" in result ? [result.image] : [])
      if (await onSend(text, ready)) {
        setDraft("")
        updateImages([])
        setImageError(undefined)
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  return (
    <div className="shrink-0 px-6 pt-3 pb-5">
      <div className="mx-auto w-full max-w-[var(--pi-content-max)]">
        <div className="rounded-2xl border border-control-border bg-surface px-4 pt-3 pb-2.5 shadow-input transition-[border-color,box-shadow] duration-150 focus-within:border-accent/40 focus-within:ring-3 focus-within:ring-accent/5">
          {images.length === 0 ? null : <div className="mb-2 flex flex-wrap gap-2" aria-label="待发送的图片">
            {images.map((image, index) => <div key={image.id} className="relative h-20 w-20 rounded-lg border border-divider bg-subtle">
              {image.preview === undefined ? <span className="flex h-full items-center justify-center text-[11px] text-tertiary">{image.error === undefined ? "读取中…" : "读取失败"}</span> : <img src={imageDataUrl(image.preview)} alt={`待发送图片 ${index + 1}`} className="h-full w-full rounded-lg object-cover" />}
              <button type="button" aria-label={`移除图片 ${index + 1}`} disabled={sending} onClick={() => { updateImages(imageRef.current.filter(item => item.id !== image.id)); setImageError(undefined) }} className="absolute -top-2 -right-2 rounded-full border border-divider bg-surface p-1 text-secondary shadow-sm hover:text-danger disabled:opacity-50"><Icon name="close" className="size-3" /></button>
            </div>)}
          </div>}
          <textarea
            aria-label="消息输入"
            className="block max-h-40 min-h-14 w-full resize-y bg-transparent py-1 text-[14px] leading-6 text-primary outline-none placeholder:text-tertiary"
            placeholder={disabled ? "先选一个会话…" : "告诉 WorkPi 你想做什么，也可以粘贴图片…"}
            rows={1}
            value={draft}
            disabled={disabled || sending}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={paste}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
          />
          {imageError === undefined ? null : <p role="alert" className="pb-1 text-[11px] text-danger">{imageError}</p>}
          <div className="flex items-center gap-2 pt-1">
            <span className="min-w-0 flex-1 text-[11px] text-tertiary">粘贴图片 <span className="mx-1 text-control-border">·</span> Enter 发送 <span className="mx-1 text-control-border">·</span> Shift + Enter 换行</span>
            <ModelPicker models={modelOptions} modelId={modelId} thinkingLevel={thinkingLevel} disabled={modelDisabled || sending} onModelChange={onModelChange} onThinkingChange={onThinkingChange} />
            {running ? <button className="flex h-8 items-center gap-1.5 rounded-lg border border-control-border bg-subtle/60 px-2.5 text-[12px] font-medium text-secondary hover:bg-subtle active:bg-hover" onClick={onAbort} title="中断当前回答">
              <Icon name="stop" className="size-3" />停止
            </button> : null}
            <button className="flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-[12px] font-medium text-white hover:bg-accent-hover active:bg-accent-active disabled:opacity-50" disabled={disabled || sending || (draft.trim() === "" && images.length === 0)} onClick={() => { void send() }}>
              {sending ? "发送中…" : "发送"} <Icon name="arrow-up" className="size-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function readImage(file: File, mimeType: ImageMimeType): Promise<ImageRead> {
  return new Promise(resolve => {
    const reader = new FileReader()
    reader.onload = () => {
      const prefix = `data:${mimeType};base64,`
      if (typeof reader.result !== "string" || !reader.result.startsWith(prefix)) resolve({ error: "读取图片失败，请重新粘贴。" })
      else resolve({ image: { type: "image", mimeType, data: reader.result.slice(prefix.length) } })
    }
    reader.onerror = () => resolve({ error: "读取图片失败，请重新粘贴。" })
    reader.onabort = () => resolve({ error: "读取图片已中断，请重新粘贴。" })
    reader.readAsDataURL(file)
  })
}
