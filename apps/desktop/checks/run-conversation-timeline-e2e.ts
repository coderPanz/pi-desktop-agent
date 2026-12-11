import { spawn } from "node:child_process"
import { access, mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { build } from "esbuild"
import electronBinary from "electron"
import { build as viteBuild } from "vite"

async function run(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-timeline-build-"))
  const main = path.resolve("apps/desktop/checks/.timeline-e2e.mjs")
  try {
    const ui = path.join(root, "ui.js")
    await Promise.all([
      build({ entryPoints: [path.resolve("apps/desktop/checks/conversation-timeline-ui.tsx")], bundle: true, platform: "browser", format: "iife", target: "chrome120", outfile: ui, logLevel: "silent" }),
      build({ entryPoints: [path.resolve("apps/desktop/checks/conversation-timeline-e2e-main.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: main, external: ["electron", "@earendil-works/*"], logLevel: "silent" }),
      viteBuild({ configFile: path.resolve("apps/desktop/vite.config.ts"), logLevel: "silent", build: { outDir: path.join(root, "renderer"), emptyOutDir: true, sourcemap: false } }),
    ])
    const assets = path.join(root, "renderer/assets")
    const css = (await readdir(assets)).find(name => name.endsWith(".css"))
    if (css === undefined) throw new Error("没有找到渲染器样式")
    const completed = path.join(root, "completed")
    const child = spawn(electronBinary as unknown as string, [main], { stdio: "inherit", env: { ...process.env, PI_TIMELINE_UI: ui, PI_TIMELINE_CSS: path.join(assets, css), PI_TIMELINE_DONE: completed } })
    const code = await new Promise<number>(resolve => child.once("exit", value => resolve(value ?? 1)))
    if (code !== 0) throw new Error(`时间线验证失败（退出码 ${code}）`)
    await access(completed).catch(() => { throw new Error("时间线验证未执行完毕") })
  } finally {
    await rm(main, { force: true })
    await rm(root, { recursive: true, force: true })
  }
}
void run().catch(error => { console.error(error); process.exitCode = 1 })
