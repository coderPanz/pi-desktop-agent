import { createRoot } from "react-dom/client"
import { useState } from "react"
import type { ViewSnapshot } from "@pi/shared-types"

import { MessageList } from "../src/renderer/src/components/MessageList.tsx"
import { isRunning, toolSlots } from "../src/renderer/src/docs.ts"

declare global {
  interface Window { timelineCheck: { setSnapshot: (snapshot: ViewSnapshot) => void; copied: string[]; opened: string[] } }
}

function App() {
  const [snapshot, setSnapshot] = useState<ViewSnapshot>()
  window.timelineCheck.setSnapshot = setSnapshot
  return <main style={{ height: "100vh", display: "flex" }}><MessageList snapshot={snapshot} running={snapshot === undefined ? false : isRunning(snapshot)} tools={snapshot === undefined ? [] : toolSlots(snapshot)} queued={[]} installations={[]} installCandidateId={null} onOpenFile={path => window.timelineCheck.opened.push(path)} onCopyPath={path => window.timelineCheck.copied.push(path)} onEdited={() => {}} onRevert={async () => true} touchedPaths={[]} changes={{ summary: undefined, loadDiff: async () => undefined, round: 0, rounds: 1, setRound: () => {} }} /></main>
}

window.timelineCheck = { setSnapshot: () => {}, copied: [], opened: [] }
createRoot(document.getElementById("root")!).render(<App />)
