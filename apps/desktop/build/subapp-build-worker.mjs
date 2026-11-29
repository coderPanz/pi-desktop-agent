/* global process */

import { cp, mkdir, stat } from "node:fs/promises"
import path from "node:path"
import { build } from "esbuild"

const [source, output] = process.argv.slice(2)
if (source === undefined || output === undefined) throw new Error("需要 source 与 output 参数")
const ui = path.join(source, "ui")
const service = path.join(source, "service", "index.ts")
if (!(await stat(path.join(ui, "index.html")).catch(() => undefined)) || !(await stat(service).catch(() => undefined)))
  throw new Error("构建源码必须包含 ui/index.html 与 service/index.ts")
await mkdir(path.join(output, "service"), { recursive: true })
await cp(ui, path.join(output, "ui"), { recursive: true, dereference: true })
await build({ entryPoints: [service], bundle: true, platform: "browser", format: "iife", target: "es2022", outfile: path.join(output, "service", "index.js") })
