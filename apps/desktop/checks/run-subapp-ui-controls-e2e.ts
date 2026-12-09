import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import electronBinary from "electron"

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-ui-controls-"))
  try {
    const child = spawn(electronBinary as unknown as string, [path.resolve("apps/desktop/checks/subapp-ui-controls-e2e.mjs")], {
      stdio: "inherit", env: { ...process.env, PI_UI_CONTROL_ROOT: root },
    })
    const code = await new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("exit", value => resolve(value ?? 1)) })
    if (code !== 0) throw new Error(`SubApp 控件验证失败（退出码 ${code}）`)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}
void run().catch(error => { console.error(error); process.exitCode = 1 })
