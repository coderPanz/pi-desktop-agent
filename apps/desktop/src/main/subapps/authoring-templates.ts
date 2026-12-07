import { lstat, mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"

import { SubappPackageError } from "./package-store.ts"

export type SubappUiTemplate = "web" | "react" | "vue"

/** 创建新目录并使用排他写入，避免覆盖用户已有源码。 */
export const createSubappTemplate = async (workspaceRoot: string, input: { packageId: string; name: string; framework: SubappUiTemplate }): Promise<string> => {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(input.packageId) || input.name.trim().length === 0 || input.name.length > 80 || !["web", "react", "vue"].includes(input.framework)) throw new SubappPackageError("应用名称、packageId 或 UI 模板无效。")
  const workspace = await realpath(workspaceRoot)
  const root = path.join(workspace, "subapps")
  await mkdir(root, { recursive: true })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw new SubappPackageError("Subapp 模板目录不能使用符号链接。")
  const source = path.join(root, input.packageId)
  try { await mkdir(source) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SubappPackageError("Subapp 源码目录已存在，不能覆盖。")
    throw error
  }
  const manifest = {
    formatVersion: 2, apiVersion: 1, packageId: input.packageId, packageVersion: "1.0.0", name: input.name.trim(), description: "使用 Subapp Service 的应用。",
    ui: { entry: "ui/index.html" },
    service: { entry: "service/index.js", methods: [{ name: "greet", allowedCallers: ["ui"], requiredCapabilities: [], inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 80 } }, required: ["name"], additionalProperties: false }, outputSchema: { type: "object", properties: { message: { type: "string", maxLength: 100 } }, required: ["message"], additionalProperties: false } }] },
    capabilities: [],
  }
  await mkdir(path.join(source, "ui"))
  await mkdir(path.join(source, "service"))
  if (input.framework !== "web") await mkdir(path.join(source, "ui", "src"))
  await writeFile(path.join(source, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" })
  await writeFile(path.join(source, "service", "index.ts"), service, { flag: "wx" })
  await writeFile(path.join(source, "ui", "style.css"), style, { flag: "wx" })
  await writeFile(path.join(source, "ui", "index.html"), input.framework === "web" ? webHtml : frameworkHtml, { flag: "wx" })
  if (input.framework !== "web") await writeFile(path.join(source, "ui", "src", input.framework === "react" ? "main.tsx" : "main.ts"), input.framework === "react" ? reactSource : vueSource, { flag: "wx" })
  return path.join("subapps", input.packageId).split(path.sep).join("/")
}

const service = `window.piSubapp.service.handle("greet", ({ name }: { name: string }) => ({ message: name.trim() ? "你好，" + name.trim() : "你好！" }))\n`
const style = `body{font:16px system-ui,sans-serif;margin:2rem;color:#172033} main{max-width:36rem;margin:auto} label{display:block;margin:1rem 0} input,button{font:inherit;padding:.5rem} button{cursor:pointer} [role=status]{min-height:1.5em}\n`
const frameworkHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SubApp</title><link rel="stylesheet" href="./style.css"></head><body><div id="root"></div><script src="./app.js"></script></body></html>\n`
const webHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SubApp</title><link rel="stylesheet" href="./style.css"></head><body><main><h1>欢迎使用</h1><form><label>姓名 <input name="name" maxlength="80"></label><button>问候</button></form><p role="status"></p></main><script>document.querySelector("form").addEventListener("submit",async event=>{event.preventDefault();const status=document.querySelector("[role=status]");try{const result=await window.piSubapp.service.call("greet",{name:event.currentTarget.elements.name.value});status.textContent=result.message}catch(error){status.textContent=error.message}})</script></body></html>\n`
const reactSource = `import { useState } from "react"\nimport { createRoot } from "react-dom/client"\n\nfunction App() {\n  const [name, setName] = useState("")\n  const [message, setMessage] = useState("")\n  return <main><h1>欢迎使用</h1><form onSubmit={async event => { event.preventDefault(); try { const result = await window.piSubapp.service.call("greet", { name }); setMessage(result.message) } catch (error) { setMessage(error instanceof Error ? error.message : "调用失败") } }}><label>姓名 <input maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label><button>问候</button></form><p role="status">{message}</p></main>\n}\ncreateRoot(document.getElementById("root")!).render(<App />)\n`
const vueSource = `import { createApp, h, ref } from "vue"\n\ncreateApp({\n  setup() {\n    const name = ref("")\n    const message = ref("")\n    const submit = async (event: Event) => { event.preventDefault(); try { const result = await window.piSubapp.service.call("greet", { name: name.value }); message.value = result.message } catch (error) { message.value = error instanceof Error ? error.message : "调用失败" } }\n    return () => h("main", [h("h1", "欢迎使用"), h("form", { onSubmit: submit }, [h("label", ["姓名 ", h("input", { maxlength: 80, value: name.value, onInput: (event: Event) => { name.value = (event.target as HTMLInputElement).value } })]), h("button", "问候")]), h("p", { role: "status" }, message.value)])\n  },\n}).mount("#root")\n`
