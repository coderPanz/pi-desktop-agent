/* global process */

import { cp, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"

const { build } = await import(process.env.SUBAPP_ESBUILD_MODULE ?? "esbuild")

const [mode, source, target, uiMode, serviceMode, frameworks] = process.argv.slice(2)
if (source === undefined || target === undefined) throw new Error("需要 source 与 target 参数")
const maxBundleBytes = 20 * 1024 * 1024

// 只向 Host 传递固定类别，避免把编译器回显的源码和依赖路径带入模型上下文。
const reportCompilerFailure = error => {
  const messages = Array.isArray(error?.errors) ? error.errors.map(item => item?.text).filter(text => typeof text === "string") : []
  const category = messages.some(text => text.startsWith("Could not resolve ")) ? "unresolved-import"
    : messages.some(text => /^(Expected |Unexpected |Unterminated |The JSX syntax extension is not currently enabled)/.test(text)) ? "syntax"
      : "compiler"
  process.stderr.write(`SUBAPP_COMPILER_FAILURE:${category}\n`)
}

if (mode === "build") {
  const ui = path.join(source, "ui")
  const service = path.join(source, "service", "index.ts")
  const uiEntry = await stat(path.join(ui, "index.html")).catch(() => undefined)
  const serviceEntry = await stat(service).catch(() => undefined)
  const uiSources = (await Promise.all(["main.tsx", "main.ts", "main.jsx", "main.js"].map(async name => {
    const filename = path.join(ui, "src", name)
    return (await stat(filename).catch(() => undefined))?.isFile() === true ? filename : undefined
  }))).filter(Boolean)
  if (uiSources.length > 1) throw new Error("UI 源码入口不唯一。")
  if (uiEntry?.isFile() !== true && uiMode !== "external-ui") throw new Error("本地应用源码必须包含 ui/index.html")
  if (serviceEntry?.isFile() !== true && (await stat(path.join(source, "service", "index.js")).catch(() => undefined))?.isFile() === true)
    throw new Error("Service 源码须使用 service/index.ts；service/index.js 是构建产物")
  if (serviceEntry?.isFile() !== true && serviceMode === "service-required") throw new Error("声明工具、Service 方法或后台任务的应用必须包含 service/index.ts")
  await mkdir(path.join(target, "ui"), { recursive: true })
  await mkdir(path.join(target, "service"), { recursive: true })
  if (uiEntry?.isFile() === true) await cp(ui, path.join(target, "ui"), { recursive: true, dereference: false, filter: filename => uiSources.length === 0 || (filename !== path.join(ui, "src") && !filename.startsWith(`${path.join(ui, "src")}${path.sep}`)) })
  else await writeFile(path.join(target, "ui", "index.html"), "<!doctype html><title>External UI</title>\n")
  const sizeOf = async directory => {
    let size = 0
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name)
      size += entry.isDirectory() ? await sizeOf(filename) : (await stat(filename)).size
    }
    return size
  }
  if (uiSources.length > 0) {
    if (!frameworks) throw new Error("缺少 Subapp UI 构建依赖，请重新构建应用。")
    const html = await readFile(path.join(target, "ui", "index.html"), "utf8")
    if (!/<script\b[^>]*\bsrc\s*=\s*["'](?:\.\/)?app\.js["']/i.test(html)) throw new Error("UI 入口必须使用 script 标签加载 ./app.js。")
    let outsideDependency = false
    const aliases = new Map([["react", "react.js"], ["react-dom/client", "react-dom-client.js"], ["react/jsx-runtime", "react-jsx-runtime.js"], ["vue", "vue.js"]])
    const snapshotOnly = {
      name: "subapp-ui-snapshot-only",
      setup(builder) {
        builder.onResolve({ filter: /^(react|react-dom\/client|react\/jsx-runtime|vue)$/ }, args => ({ path: path.join(frameworks, aliases.get(args.path)) }))
        builder.onLoad({ filter: /.*/, namespace: "file" }, async args => {
          const actual = await realpath(args.path).catch(() => undefined)
          if (actual === undefined || (!actual.startsWith(`${source}${path.sep}`) && !actual.startsWith(`${frameworks}${path.sep}`))) {
            outsideDependency = true
            return { errors: [{ text: "UI 依赖必须位于源码快照或宿主框架目录内。" }] }
          }
        })
      },
    }
    let result
    try {
      result = await build({ entryPoints: uiSources, bundle: true, platform: "browser", format: "iife", target: "es2022", jsx: "automatic", outfile: path.join(target, "ui", "app.js"), write: false, tsconfigRaw: {}, plugins: [snapshotOnly] })
    } catch (error) {
      if (outsideDependency) throw new Error("UI 依赖必须位于源码快照或宿主框架目录内。")
      reportCompilerFailure(error)
      throw new Error("Subapp UI compiler failed.")
    }
    const files = result.outputFiles
    if (files.length < 1 || files.some(file => !["app.js", "app.css"].includes(path.basename(file.path)))) throw new Error("UI 构建产物无效。")
    if (files.some(file => path.basename(file.path) === "app.css") && !/<link\b[^>]*\bhref\s*=\s*["'](?:\.\/)?app\.css["']/i.test(html)) throw new Error("UI 引入 CSS 时必须在 index.html 加载 ./app.css。")
    if (await sizeOf(path.join(target, "ui")) + files.reduce((sum, file) => sum + file.contents.byteLength, 0) > maxBundleBytes) throw new Error("Subapp 构建产物超过大小上限。")
    for (const file of files) {
      if (await stat(file.path).catch(() => undefined) !== undefined) throw new Error("UI 构建产物与已有文件冲突。")
      await writeFile(file.path, file.contents, { flag: "wx" })
    }
  }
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
      reportCompilerFailure(error)
      throw new Error("Subapp Service compiler failed.")
    }
    const bundle = result.outputFiles[0]
    if (bundle === undefined || result.outputFiles.length !== 1) throw new Error("Service 构建产物无效。")
    if (await sizeOf(path.join(target, "ui")) + bundle.contents.byteLength > maxBundleBytes) throw new Error("Subapp 构建产物超过大小上限。")
    await writeFile(path.join(target, "service", "index.js"), bundle.contents, { flag: "wx" })
  }
  else await writeFile(path.join(target, "service", "index.js"), "// No service handlers.\n")
} else throw new Error("无效的 Subapp 构建模式。")
