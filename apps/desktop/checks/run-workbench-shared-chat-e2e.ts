import { spawn } from "node:child_process"
import { rm } from "node:fs/promises"
import path from "node:path"
import electronBinary from "electron"
import { build } from "esbuild"

const output = path.resolve("apps/desktop/checks/.workbench-shared-chat-e2e.mjs")
try {
  await build({ entryPoints: [path.resolve("apps/desktop/checks/workbench-shared-chat-e2e-main.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: output, external: ["electron", "@pi/*"] })
  const child = spawn(electronBinary as unknown as string, [output], { stdio: "inherit", env: process.env })
  const code = await new Promise<number>(resolve => child.once("exit", value => resolve(value ?? 1)))
  if (code !== 0) throw new Error(`共享聊天运行验证失败（退出码 ${code}）`)
} finally { await rm(output, { force: true }) }
