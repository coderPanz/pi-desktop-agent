import { createRoot } from "react-dom/client"
import { Composer } from "../src/renderer/src/components/Composer.tsx"
import type { ChatImage } from "@pi/shared-types"

declare global {
  interface Window {
    imageCheck: { accept: boolean; sent: { text: string; images: readonly ChatImage[] }[] }
  }
}
window.imageCheck = { accept: false, sent: [] }
createRoot(document.getElementById("root")!).render(<Composer disabled={false} running={false} onAbort={() => {}} onSend={async (text, images) => {
  window.imageCheck.sent.push({ text, images })
  return window.imageCheck.accept
}} />)
