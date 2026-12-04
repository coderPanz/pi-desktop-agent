/* global process */

import { Buffer } from "node:buffer"
import { constants } from "node:fs"
import { cp, lstat, mkdir, open, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"

const { build } = await import(process.env.SUBAPP_ESBUILD_MODULE ?? "esbuild")

const [mode, source, target, uiMode, serviceMode] = process.argv.slice(2)
if (source === undefined || target === undefined) throw new Error("需要 source 与 target 参数")

if (mode === "snapshot") {
  // 连目录遍历都在只读白名单中完成，替换祖先目录指向外部时由内核拒绝。
  const root = await lstat(source)
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("Subapp 源码目录不能是符号链接。")
  const sourceRoot = await realpath(source)
  if (sourceRoot !== source) throw new Error("Subapp 源码目录在构建时发生变化。")
  let bytes = 0
  let entries = 0
  const walk = async (directory, destination) => {
    await mkdir(destination)
    for (const name of await readdir(directory)) {
      if (++entries > 10_000) throw new Error("Subapp 源码文件数量超过上限。")
      const filename = path.join(directory, name)
      const fileStat = await lstat(filename)
      if (fileStat.isSymbolicLink()) throw new Error("Subapp 源码不允许符号链接。")
      const actual = await realpath(filename)
      if (!actual.startsWith(`${sourceRoot}${path.sep}`)) throw new Error("Subapp 源码路径越过源码目录。")
      if (fileStat.isDirectory()) await walk(filename, path.join(destination, name))
      else if (fileStat.isFile()) {
        if (fileStat.nlink !== 1) throw new Error("Subapp 源码不允许硬链接。")
        const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const opened = await file.stat()
          if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== fileStat.dev || opened.ino !== fileStat.ino || await realpath(filename) !== actual)
            throw new Error("Subapp 源码在构建时发生变化。")
          bytes += opened.size
          if (bytes > 20 * 1024 * 1024) throw new Error("Subapp 源码超过大小上限。")
          const contents = Buffer.alloc(opened.size + 1)
          let offset = 0
          while (offset < contents.length) {
            const { bytesRead } = await file.read(contents, offset, contents.length - offset, offset)
            if (bytesRead === 0) break
            offset += bytesRead
          }
          const after = await file.stat()
          if (offset !== opened.size || after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs)
            throw new Error("Subapp 源码在构建时发生变化。")
          await writeFile(path.join(destination, name), contents.subarray(0, offset), { flag: "wx" })
        } finally { await file.close() }
      } else throw new Error("Subapp 源码包含不支持的文件类型。")
    }
  }
  await walk(source, target)
} else if (mode === "build") {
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
  if (serviceEntry?.isFile() === true) await build({ entryPoints: [service], bundle: true, platform: "browser", format: "iife", target: "es2022", outfile: path.join(target, "service", "index.js") })
  else await writeFile(path.join(target, "service", "index.js"), "// No service handlers.\n")
} else throw new Error("无效的 Subapp 构建模式。")
