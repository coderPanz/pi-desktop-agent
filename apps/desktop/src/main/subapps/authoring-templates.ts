import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"

import { SubappPackageError, validateSubappPackageManifest } from "./package-store.ts"

export type SubappUiTemplate = "web" | "react" | "vue"
export type SubappStarter = "basic" | "task-board"

/** 创建新目录并使用排他写入，避免覆盖用户已有源码。 */
export const createSubappTemplate = async (workspaceRoot: string, input: { packageId: string; name: string; framework: SubappUiTemplate; starter?: SubappStarter }, taskBoardRoot?: string): Promise<string> => {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(input.packageId) || input.name.trim().length === 0 || input.name.length > 80 || !["web", "react", "vue"].includes(input.framework) || (input.starter !== undefined && !["basic", "task-board"].includes(input.starter))) throw new SubappPackageError("应用名称、packageId 或 UI 模板无效。")
  if (input.starter === "task-board" && input.framework !== "web") throw new SubappPackageError("任务清单起点当前只支持 web；React 或 Vue 请使用基础模板。")
  // Load the bundled example before reserving the destination so a missing resource does not leave an empty project.
  const [taskBoard, kit] = await Promise.all([input.starter === "task-board" ? loadTaskBoard(taskBoardRoot, input) : undefined, loadSubappUiKit()])
  const manifest = taskBoard?.manifest ?? {
    formatVersion: 2, apiVersion: 1, packageId: input.packageId, packageVersion: "1.0.0", name: input.name.trim(), description: "使用 Subapp Service 的应用。",
    ui: { entry: "ui/index.html" },
    service: { entry: "service/index.js", methods: [{ name: "greet", allowedCallers: ["ui"], requiredCapabilities: [], inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 80 } }, required: ["name"], additionalProperties: false }, outputSchema: { type: "object", properties: { message: { type: "string", maxLength: 100 } }, required: ["message"], additionalProperties: false } }] },
    capabilities: [],
  }
  const files: Record<string, string> = {
    "manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "service/index.ts": taskBoard?.service ?? service,
    "ui/index.html": taskBoard === undefined ? (input.framework === "web" ? webHtml : frameworkHtml) : taskBoard.html.replace("</head>", '<link rel="stylesheet" href="./pi-controls.css">\n</head>').replace("<body>", '<body class="pi-ui">'),
    "ui/pi-controls.css": kit.css,
    "ui/pi-controls.js": kit.js,
    "ui/pi-icons.js": kit.icons,
    "ui/pi-icons-license.txt": kit.iconLicense,
  }
  if (taskBoard === undefined) files["ui/style.css"] = style
  if (input.framework !== "web") files[`ui/src/${input.framework === "react" ? "main.tsx" : "main.ts"}`] = input.framework === "react" ? reactSource : vueSource
  if (input.framework === "react") {
    files["ui/src/pi-select.tsx"] = kit.select
    files["ui/src/pi-icon.tsx"] = kit.reactIcons
  }
  return await writeNewSubappSource(workspaceRoot, input.packageId, files)
}

/** 只创建新项目；文件列表由宿主生成，禁止路径穿越和覆盖现有目录。 */
export const writeNewSubappSource = async (workspaceRoot: string, packageId: string, files: Readonly<Record<string, string>>): Promise<string> => {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(packageId) || Object.keys(files).length === 0 || Object.keys(files).some(name => !/^(?:manifest\.json|subapp\.spec\.json|ui\/(?:index\.html|style\.css|pi-controls\.(?:css|js)|pi-icons(?:\.js|-license\.txt)|app\.js|src\/(?:main\.tsx|main\.ts|pi-select\.tsx|pi-icon\.tsx))|service\/index\.ts)$/.test(name))) throw new SubappPackageError("Subapp 源码文件列表无效。")
  const workspace = await realpath(workspaceRoot)
  const root = path.join(workspace, "subapps")
  await mkdir(root, { recursive: true })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw new SubappPackageError("Subapp 模板目录不能使用符号链接。")
  const source = path.join(root, packageId)
  try { await mkdir(source) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SubappPackageError("Subapp 源码目录已存在，不能覆盖。")
    throw error
  }
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(source, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, { flag: "wx" })
  }
  return path.join("subapps", packageId).split(path.sep).join("/")
}

/** 构建后的主进程和源码检查使用不同的资源位置，均只读取随项目发布的固定文件。 */
export const loadSubappUiKit = async (): Promise<{ css: string; js: string; select: string; icons: string; reactIcons: string; iconLicense: string }> => {
  for (const directory of [new URL("../build/templates/ui-kit/", import.meta.url), new URL("../../subapp-ui-kit/", import.meta.url)]) {
    try {
      const [css, js, select, icons, reactIcons, iconLicense] = await Promise.all(["controls.css", "controls.js", "Select.tsx", "pi-icons.js", "pi-icon.tsx", "pi-icons-license.txt"].map(file => readFile(new URL(file, directory), "utf8")))
      return { css: css!, js: js!, select: select!, icons: icons!, reactIcons: reactIcons!, iconLicense: iconLicense! }
    } catch { /* 尝试另一个固定位置。 */ }
  }
  throw new SubappPackageError("缺少 Subapp UI 组件资源，请重新构建桌面应用。")
}

const loadTaskBoard = async (root: string | undefined, input: { packageId: string; name: string }) => {
  if (root === undefined) throw new SubappPackageError("缺少任务清单模板，请重新构建桌面应用。")
  try {
    const [manifestText, html, serviceSource] = await Promise.all([
      readFile(path.join(root, "manifest.json"), "utf8"),
      readFile(path.join(root, "ui/index.html"), "utf8"),
      readFile(path.join(root, "service/index.ts"), "utf8"),
    ])
    const manifest = validateSubappPackageManifest(JSON.parse(manifestText) as unknown)
    const generatedManifest = { ...manifest, packageId: input.packageId, packageVersion: "1.0.0", name: input.name.trim() }
    validateSubappPackageManifest(generatedManifest)
    if (!html.includes("<title>任务清单</title>") || !html.includes("<h1>任务清单</h1>")) throw new Error("任务清单模板缺少名称位置。")
    const escapedName = input.name.trim().replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!)
    return { manifest: generatedManifest, html: html.replace("<title>任务清单</title>", () => `<title>${escapedName}</title>`).replace("<h1>任务清单</h1>", () => `<h1>${escapedName}</h1>`), service: serviceSource }
  } catch {
    throw new SubappPackageError("无法读取任务清单模板，请重新构建桌面应用。")
  }
}

const service = `window.piSubapp.service.handle("greet", ({ name }: { name: string }) => ({ message: name.trim() ? "你好，" + name.trim() : "你好！" }))\n`
const style = `body{font:16px system-ui,sans-serif;margin:2rem;color:#172033} main{max-width:36rem;margin:auto} label{display:block;margin:1rem 0} input,button{font:inherit;padding:.5rem} button{cursor:pointer} [role=status]{min-height:1.5em}\n`
const frameworkHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SubApp</title><link rel="stylesheet" href="./style.css"><link rel="stylesheet" href="./pi-controls.css"></head><body class="pi-ui"><div id="root"></div><script src="./app.js"></script></body></html>\n`
const webHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SubApp</title><link rel="stylesheet" href="./style.css"><link rel="stylesheet" href="./pi-controls.css"></head><body class="pi-ui"><main><h1>欢迎使用</h1><form><label>姓名 <input name="name" maxlength="80"></label><button>问候</button></form><p role="status"></p></main><script>document.querySelector("form").addEventListener("submit",async event=>{event.preventDefault();const status=document.querySelector("[role=status]");try{const result=await window.piSubapp.service.call("greet",{name:event.currentTarget.elements.name.value});status.textContent=result.message}catch(error){status.textContent=error.message}})</script></body></html>\n`
const reactSource = `import { useState } from "react"\nimport { createRoot } from "react-dom/client"\n\nfunction App() {\n  const [name, setName] = useState("")\n  const [message, setMessage] = useState("")\n  return <main><h1>欢迎使用</h1><form onSubmit={async event => { event.preventDefault(); try { const result = await window.piSubapp.service.call("greet", { name }); setMessage(result.message) } catch (error) { setMessage(error instanceof Error ? error.message : "调用失败") } }}><label>姓名 <input maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label><button>问候</button></form><p role="status">{message}</p></main>\n}\ncreateRoot(document.getElementById("root")!).render(<App />)\n`
const vueSource = `import { createApp, h, ref } from "vue"\n\ncreateApp({\n  setup() {\n    const name = ref("")\n    const message = ref("")\n    const submit = async (event: Event) => { event.preventDefault(); try { const result = await window.piSubapp.service.call("greet", { name: name.value }); message.value = result.message } catch (error) { message.value = error instanceof Error ? error.message : "调用失败" } }\n    return () => h("main", [h("h1", "欢迎使用"), h("form", { onSubmit: submit }, [h("label", ["姓名 ", h("input", { maxlength: 80, value: name.value, onInput: (event: Event) => { name.value = (event.target as HTMLInputElement).value } })]), h("button", "问候")]), h("p", { role: "status" }, message.value)])\n  },\n}).mount("#root")\n`
