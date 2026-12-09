import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import electronBinary from "electron"
import { build } from "esbuild"

async function run(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-sidebar-overlays-"))
  const main = path.resolve("apps/desktop/checks/.sidebar-overlays-e2e.mjs")
  try {
    await Promise.all([
      build({ entryPoints: [path.resolve("apps/desktop/checks/sidebar-overlays-ui.tsx")], bundle: true, platform: "browser", format: "iife", jsx: "automatic", target: "chrome120", outfile: path.join(root, "ui.js"), logLevel: "silent" }),
      build({ entryPoints: [path.resolve("apps/desktop/checks/sidebar-overlays-e2e-main.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: main, external: ["electron"], logLevel: "silent" }),
    ])
    const child = spawn(electronBinary as unknown as string, [main], { stdio: "inherit", env: { ...process.env, PI_SIDEBAR_OVERLAY_FIXTURE: root } })
    const code = await new Promise<number>(resolve => child.once("exit", value => resolve(value ?? 1)))
    if (code !== 0) throw new Error(`侧栏浮层验证失败（退出码 ${code}）`)
  } finally {
    await rm(main, { force: true })
    await rm(root, { recursive: true, force: true })
  }
}

void run().catch(error => { console.error(error); process.exitCode = 1 })
