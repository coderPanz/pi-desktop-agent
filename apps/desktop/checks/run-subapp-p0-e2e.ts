import { spawn } from "node:child_process"
import { rm } from "node:fs/promises"
import path from "node:path"

import electronBinary from "electron"
import { build } from "esbuild"

const output = path.resolve("apps/desktop/checks/.subapp-p0-e2e.mjs")

const run = async (): Promise<void> => {
  await build({
    entryPoints: [path.resolve("apps/desktop/checks/subapp-p0-e2e-main.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: output,
    external: ["electron", "@earendil-works/*", "typebox"],
  })
  const child = spawn(electronBinary as unknown as string, [output], { stdio: "inherit", env: process.env })
  const code = await new Promise<number>(resolve => child.once("exit", value => resolve(value ?? 1)))
  await rm(output, { force: true })
  process.exitCode = code
}

void run().catch(error => {
  console.error("P0.8 构建或运行失败", error)
  process.exitCode = 1
})
