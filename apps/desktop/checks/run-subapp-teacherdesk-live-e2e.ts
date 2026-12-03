import { mkdtemp, rm } from "node:fs/promises"
import { spawn } from "node:child_process"
import os from "node:os"
import path from "node:path"

import electron from "electron"
import { build } from "esbuild"

const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-teacherdesk-live-run-"))
try {
  const main = path.resolve("apps/desktop/checks/.subapp-teacherdesk-live-e2e.mjs")
  const preload = path.join(root, "preload.mjs")
  await build({ entryPoints: [path.resolve("apps/desktop/checks/subapp-teacherdesk-live-e2e-main.ts")], outfile: main, bundle: true, platform: "node", format: "esm", target: "node22", external: ["electron", "@earendil-works/*", "@pi/core"] })
  await build({ entryPoints: [path.resolve("apps/desktop/src/subapp-preload/index.ts")], outfile: preload, bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"] })
  const child = spawn(electron as unknown as string, [main], { stdio: "inherit", env: { ...process.env, PI_SUBAPP_EMBED_PRELOAD: preload } })
  const code = await new Promise<number | null>(resolve => child.once("exit", resolve))
  if (code !== 0) process.exitCode = code ?? 1
} finally {
  await rm(path.resolve("apps/desktop/checks/.subapp-teacherdesk-live-e2e.mjs"), { force: true })
  await rm(root, { recursive: true, force: true })
}
