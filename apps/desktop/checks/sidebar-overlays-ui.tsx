import { createRoot } from "react-dom/client"
import { useState } from "react"
import type { SubappInstallation } from "@pi/shared-types"

import { ConversationRow } from "../src/renderer/src/components/ConversationRow.tsx"
import { SubappSidebarMenu } from "../src/renderer/src/components/SubappSidebarMenu.tsx"

declare global {
  interface Window { sidebarOverlayEvents: string[] }
}

window.sidebarOverlayEvents = []
const installation: SubappInstallation = {
  installationId: "app-1", packageId: "example-app", packageVersion: "1.0.0", packageHash: "hash", state: "ready", createdAt: 1, updatedAt: 1,
  grant: { installationId: "app-1", packageId: "example-app", packageVersion: "1.0.0", grantedAt: 1, capabilities: ["ai.run"], scopedCapabilities: [] },
}

function Fixture() {
  const [modelId, setModelId] = useState<string | undefined>()
  return (
  <aside aria-label="会话侧栏" className="px-3" style={{ width: 264 }}>
    <SubappSidebarMenu installations={[{ ...installation, aiModelId: modelId }]} activeId="app-1" workshopActive={false} uninstallingId={undefined}
      onOpenWorkshop={() => {}} onOpenApp={() => {}} onCloseApp={() => window.sidebarOverlayEvents.push("close")}
      onReloadApp={() => window.sidebarOverlayEvents.push("reload")} onRenameApp={() => {}} models={[{ id: "first", name: "第一个模型", thinkingLevels: ["off"] }, { id: "second", name: "第二个模型", thinkingLevels: ["off"] }]} defaultModelId="first" onSetAiModel={(_id, value) => { setModelId(value ?? undefined); window.sidebarOverlayEvents.push(`model:${value ?? "default"}`) }} onUninstallApp={() => {}} />
    <div style={{ marginTop: 256 }}>
      <ConversationRow item={{ id: 1, parent: undefined, busy: false, queued: 0, title: "测试会话", pinned: false, updatedAt: undefined }}
        active={false} deletable depth={0} branch={undefined} now={0}
        actions={{ select: () => {}, delete: () => window.sidebarOverlayEvents.push("delete"), rename: () => {}, pin: () => window.sidebarOverlayEvents.push("pin"), toggle: () => {} }} />
    </div>
  </aside>
  )
}
createRoot(document.getElementById("root")!).render(<Fixture />)
