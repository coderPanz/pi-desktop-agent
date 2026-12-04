/* global process */

import { cp, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"

const { build } = await import(process.env.SUBAPP_ESBUILD_MODULE ?? "esbuild")

const [mode, source, target, uiMode, serviceMode] = process.argv.slice(2)
if (source === undefined || target === undefined) throw new Error("需要 source 与 target 参数")
const maxBundleBytes = 20 * 1024 * 1024

if (mode === "build") {
  const ui = path.join(source, "ui")
  const service = path.join(source, "service", "index.ts")
  const uiEntry = await stat(path.join(ui, "index.html")).catch(() => undefined)
  const serviceEntry = await stat(service).catch(() => undefined)
  if (uiEntry?.isFile() !== true && uiMode !== "external-ui") throw new Error("本地应用源码必须包含 ui/index.html")
  if (serviceEntry?.isFile() !== true && (await stat(path.join(source, "service", "index.js")).catch(() => undefined))?.isFile() === true)
    throw new Error("Service 源码须使用 service/index.ts；service/index.js 是构建产物")
  if (serviceEntry?.isFile() !== true && serviceMode === "service-required") throw new Error("声明工具、Service 方法或后台任务的应用必须包含 service/index.ts")
  await mkdir(path.join(target, "ui"), { recursive: true })
  await mkdir(path.join(target, "service"), { recursive: true })
  if (uiEntry?.isFile() === true) await cp(ui, path.join(target, "ui"), { recursive: true, dereference: false })
  else await writeFile(path.join(target, "ui", "index.html"), "<!doctype html><title>External UI</title>\n")
  if (serviceEntry?.isFile() === true) {
    let outsideDependency = false
    const snapshotOnly = {
      name: "subapp-snapshot-only",
      setup(builder) {
        builder.onLoad({ filter: /.*/, namespace: "file" }, async args => {
          const actual = await realpath(args.path).catch(() => undefined)
          if (actual === undefined || !actual.startsWith(`${source}${path.sep}`)) {
            outsideDependency = true
            return { errors: [{ text: "Service 依赖必须位于源码快照内。" }] }
          }
        })
      },
    }
    let result
    try {
      // 不自动加载宿主或源码中的 tsconfig，避免配置扩展绕过依赖边界。
      result = await build({ entryPoints: [service], bundle: true, platform: "browser", format: "iife", target: "es2022", outfile: path.join(target, "service", "index.js"), write: false, tsconfigRaw: {}, plugins: [snapshotOnly] })
    } catch (error) {
      if (outsideDependency) throw new Error("Service 依赖必须位于源码快照内。")
      throw error
    }
    const sizeOf = async directory => {
      let size = 0
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const filename = path.join(directory, entry.name)
        size += entry.isDirectory() ? await sizeOf(filename) : (await stat(filename)).size
      }
      return size
    }
    const bundle = result.outputFiles[0]
    if (bundle === undefined || result.outputFiles.length !== 1) throw new Error("Service 构建产物无效。")
    if (await sizeOf(path.join(target, "ui")) + bundle.contents.byteLength > maxBundleBytes) throw new Error("Subapp 构建产物超过大小上限。")
    await writeFile(path.join(target, "service", "index.js"), bundle.contents, { flag: "wx" })
  }
  else await writeFile(path.join(target, "service", "index.js"), "// No service handlers.\n")
} else throw new Error("无效的 Subapp 构建模式。")
