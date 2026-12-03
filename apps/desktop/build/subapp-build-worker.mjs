/* global process */

import { cp, mkdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { build } from "esbuild"

const [source, output, uiMode, serviceMode] = process.argv.slice(2)
if (source === undefined || output === undefined) throw new Error("需要 source 与 output 参数")
const ui = path.join(source, "ui")
const service = path.join(source, "service", "index.ts")
const uiEntry = await stat(path.join(ui, "index.html")).catch(() => undefined)
const serviceEntry = await stat(service).catch(() => undefined)
if (uiEntry?.isFile() !== true && uiMode !== "external-ui") throw new Error("本地应用源码必须包含 ui/index.html")
if (serviceEntry?.isFile() !== true && (await stat(path.join(source, "service", "index.js")).catch(() => undefined))?.isFile() === true)
  throw new Error("Service 源码须使用 service/index.ts；service/index.js 是构建产物")
if (serviceEntry?.isFile() !== true && serviceMode === "service-required") throw new Error("声明工具的应用必须包含 service/index.ts")
await mkdir(path.join(output, "ui"), { recursive: true })
await mkdir(path.join(output, "service"), { recursive: true })
if (uiEntry?.isFile() === true) await cp(ui, path.join(output, "ui"), { recursive: true, dereference: true })
else await writeFile(path.join(output, "ui", "index.html"), "<!doctype html><title>External UI</title>\n")
if (serviceEntry?.isFile() === true) await build({ entryPoints: [service], bundle: true, platform: "browser", format: "iife", target: "es2022", outfile: path.join(output, "service", "index.js") })
else await writeFile(path.join(output, "service", "index.js"), "// No service handlers.\n")
