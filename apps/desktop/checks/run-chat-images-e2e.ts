import { spawn } from "node:child_process"
import { access, mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { build } from "esbuild"
import electronBinary from "electron"
import { build as viteBuild } from "vite"

async function run(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-chat-images-build-"))
  const main = path.resolve("apps/desktop/checks/.chat-images-e2e.mjs")
  try {
    const ui = path.join(root, "ui.js")
    await Promise.all([
      build({ entryPoints: [path.resolve("apps/desktop/checks/chat-images-ui.tsx")], bundle: true, platform: "browser", format: "iife", target: "chrome120", outfile: ui, logLevel: "silent" }),
      build({ entryPoints: [path.resolve("apps/desktop/checks/chat-images-e2e-main.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: main, external: ["electron", "@earendil-works/*"], logLevel: "silent" }),
      viteBuild({ configFile: path.resolve("apps/desktop/vite.config.ts"), logLevel: "silent", build: { outDir: path.join(root, "renderer"), emptyOutDir: true, sourcemap: false } }),
    ])
    const assets = path.join(root, "renderer/assets")
    const css = (await readdir(assets)).find(name => name.endsWith(".css"))
    if (css === undefined) throw new Error("没有找到渲染器样式")
    const completed = path.join(root, "completed")
    const child = spawn(electronBinary as unknown as string, [main], { stdio: "inherit", env: { ...process.env, PI_CHAT_IMAGE_UI: ui, PI_CHAT_IMAGE_CSS: path.join(assets, css), PI_CHAT_IMAGE_DONE: completed } })
    const code = await new Promise<number>(resolve => child.once("exit", value => resolve(value ?? 1)))
    if (code !== 0) throw new Error(`图片端到端验证失败（退出码 ${code}）`)
    await access(completed).catch(() => { throw new Error("图片端到端验证未执行完毕") })
  } finally {
    await rm(main, { force: true })
    await rm(root, { recursive: true, force: true })
  }
}
void run().catch(error => { console.error(error); process.exitCode = 1 })
