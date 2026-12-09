import { SubappPackageError, validateSubappPackageManifest } from "./package-store.ts"
import { loadSubappUiKit, writeNewSubappSource } from "./authoring-templates.ts"

export interface DeclarativeSubappSpec {
  packageId: string
  name: string
  collection: string
  fields: readonly { name: string; label: string; type: "text" | "number" | "boolean"; required: boolean }[]
}

/** 将有限的数据声明编译为普通源码；不执行输入中的代码，也不安装应用。 */
export const createDeclarativeSubapp = async (workspaceRoot: string, input: DeclarativeSubappSpec): Promise<string> => {
  const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
  const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every(key => keys.includes(key))
  const identifier = /^[a-z][a-z0-9_]{0,63}$/
  if (!object(input) || !onlyKeys(input, ["packageId", "name", "collection", "fields"]) || typeof input.packageId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(input.packageId) || typeof input.name !== "string" || input.name.trim().length === 0 || input.name.length > 80 || typeof input.collection !== "string" || !identifier.test(input.collection) || !Array.isArray(input.fields) || input.fields.length < 1 || input.fields.length > 8) throw new SubappPackageError("声明式应用的名称、packageId、集合或字段无效。")
  const names = new Set(["id", "constructor", "prototype", "__proto__"])
  for (const field of input.fields) {
    if (!object(field) || !onlyKeys(field, ["name", "label", "type", "required"]) || typeof field.name !== "string" || !identifier.test(field.name) || names.has(field.name) || typeof field.label !== "string" || field.label.trim().length === 0 || field.label.length > 80 || typeof field.type !== "string" || !["text", "number", "boolean"].includes(field.type) || typeof field.required !== "boolean") throw new SubappPackageError("声明式字段无效、重复或使用了保留名称。")
    names.add(field.name)
  }
  const spec: DeclarativeSubappSpec = { packageId: input.packageId, name: input.name.trim(), collection: input.collection, fields: input.fields.map(field => ({ ...field, label: field.label.trim() })) }
  const properties = Object.fromEntries(spec.fields.map(field => [field.name, field.type === "text" ? { type: "string", ...(field.required ? { minLength: 1 } : {}), maxLength: 120 } : { type: field.type }]))
  const required = spec.fields.filter(field => field.required).map(field => field.name)
  const fieldsSchema = { type: "object", properties, required, additionalProperties: false }
  const recordSchema = { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 64 }, ...properties }, required: ["id", ...required], additionalProperties: false }
  const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false })
  const resultSchema = objectSchema({ ok: { type: "boolean" } }, ["ok"])
  const method = (name: string, inputSchema: Record<string, unknown>, outputSchema: Record<string, unknown>) => ({ name, allowedCallers: ["ui"], requiredCapabilities: ["storage.records"], inputSchema, outputSchema })
  const manifest = validateSubappPackageManifest({
    formatVersion: 3, apiVersion: 1, packageId: spec.packageId, packageVersion: "1.0.0", name: spec.name, description: "管理本地结构化记录。",
    ui: { entry: "ui/index.html" },
    service: { entry: "service/index.js", methods: [
      method("create_record", fieldsSchema, recordSchema),
      method("list_records", objectSchema({ after: { type: "string", minLength: 1, maxLength: 256 } }), objectSchema({ items: { type: "array", items: recordSchema, maxItems: 10 }, nextCursor: { type: "string", minLength: 1, maxLength: 256 } }, ["items"])),
      method("update_record", objectSchema({ expected: recordSchema, data: fieldsSchema }, ["expected", "data"]), resultSchema),
      method("delete_record", objectSchema({ expected: recordSchema }, ["expected"]), resultSchema),
    ] },
    capabilities: [{ name: "storage.records", required: true, reason: "保存和管理应用记录。" }],
    storageSchemaVersion: 1,
    recordModels: [{ collection: spec.collection, keyField: "id", schema: recordSchema }],
    storageMigrations: [{ from: 0, to: 1, operations: [] }],
  })
  const config = JSON.stringify({ name: spec.name, collection: spec.collection, fields: spec.fields })
  return await writeNewSubappSource(workspaceRoot, spec.packageId, {
    "subapp.spec.json": `${JSON.stringify(spec, null, 2)}\n`,
    "manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "service/index.ts": `const config = ${config}\n${serviceSource}`,
    "ui/index.html": html,
    "ui/app.js": `const config = ${config}\n${uiSource}`,
    "ui/style.css": css,
    "ui/pi-controls.css": (await loadSubappUiKit()).css,
  })
}

const serviceSource = `
const records = window.piSubapp.storage.records
const collection = config.collection
window.piSubapp.service.handle("create_record", async (data) => {
  const item = { ...data, id: crypto.randomUUID() }
  const result = await records.conditionalBatch([{ collection, key: item.id, exists: false }], [{ type: "put", collection, key: item.id, value: item }])
  if (!result.ok) throw new Error("记录编号冲突，请重试。")
  return item
})
window.piSubapp.service.handle("list_records", async ({ after }) => {
  const page = await records.query(collection, { limit: 10, ...(after ? { after } : {}) })
  return { items: page.records.map(record => record.value), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
})
window.piSubapp.service.handle("update_record", async ({ expected, data }) => {
  const value = { ...data, id: expected.id }
  const result = await records.conditionalBatch([{ collection, key: expected.id, exists: true, value: expected }], [{ type: "put", collection, key: expected.id, value }])
  return { ok: result.ok }
})
window.piSubapp.service.handle("delete_record", async ({ expected }) => {
  const result = await records.conditionalBatch([{ collection, key: expected.id, exists: true, value: expected }], [{ type: "delete", collection, key: expected.id }])
  return { ok: result.ok }
})
`

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>记录管理</title><link rel="stylesheet" href="./style.css"><link rel="stylesheet" href="./pi-controls.css"></head>
<body class="pi-ui"><main><h1></h1><form><fieldset><legend>添加记录</legend><div id="fields"></div><button type="submit">保存</button><button type="button" id="cancel" hidden>取消编辑</button></fieldset></form><p role="status" aria-live="polite"></p><section><h2>记录</h2><ul id="records"></ul><button type="button" id="previous">上一页</button> <button type="button" id="next">下一页</button></section></main><script src="./app.js"></script></body></html>\n`

const uiSource = `
const form = document.querySelector("form")
const fieldset = form.querySelector("fieldset")
const status = document.querySelector("[role=status]")
const list = document.querySelector("#records")
const previous = document.querySelector("#previous")
const next = document.querySelector("#next")
const cancel = document.querySelector("#cancel")
const cursors = [undefined]
let page = 0
let nextCursor
let editing
let busy = false
const inputs = new Map()
document.title = config.name
document.querySelector("h1").textContent = config.name
for (const field of config.fields) {
  const label = document.createElement("label")
  label.textContent = field.label
  const input = document.createElement("input")
  input.name = field.name
  input.type = field.type === "text" ? "text" : field.type === "number" ? "number" : "checkbox"
  if (field.type === "text") input.maxLength = 120
  if (field.type === "number") input.step = "any"
  if (field.type !== "boolean") input.required = field.required
  label.append(input)
  document.querySelector("#fields").append(label)
  inputs.set(field.name, input)
}
const reset = () => { editing = undefined; form.reset(); fieldset.querySelector("legend").textContent = "添加记录"; cancel.hidden = true }
const readFields = () => {
  const data = {}
  for (const field of config.fields) {
    const input = inputs.get(field.name)
    if (field.type === "boolean") data[field.name] = input.checked
    else if (field.type === "number") {
      if (input.value !== "") {
        const number = input.valueAsNumber
        if (!Number.isFinite(number)) throw new Error("请输入有效数字。")
        data[field.name] = number
      }
    } else if (field.required || input.value !== "") data[field.name] = input.value
  }
  return data
}
const showError = error => { status.textContent = error instanceof Error ? error.message : "操作失败，请重试。" }
const run = async action => {
  if (busy) return
  busy = true
  fieldset.disabled = true
  previous.disabled = true
  next.disabled = true
  try { await action() } catch (error) { showError(error) }
  finally { busy = false; fieldset.disabled = false; previous.disabled = page === 0; next.disabled = !nextCursor }
}
const render = async () => {
  const result = await window.piSubapp.service.call("list_records", cursors[page] ? { after: cursors[page] } : {})
  nextCursor = result.nextCursor
  list.replaceChildren()
  for (const item of result.items) {
    const row = document.createElement("li")
    const text = document.createElement("span")
    text.textContent = config.fields.map(field => field.label + "：" + (item[field.name] === undefined ? "—" : String(item[field.name]))).join(" · ")
    const edit = document.createElement("button")
    edit.type = "button"; edit.textContent = "编辑"
    edit.addEventListener("click", () => {
      if (busy) return
      editing = item
      for (const field of config.fields) {
        const input = inputs.get(field.name)
        if (field.type === "boolean") input.checked = item[field.name] === true
        else input.value = item[field.name] === undefined ? "" : String(item[field.name])
      }
      fieldset.querySelector("legend").textContent = "编辑记录"
      cancel.hidden = false
    })
    const remove = document.createElement("button")
    remove.type = "button"; remove.textContent = "删除"
    const cancelDelete = document.createElement("button")
    cancelDelete.type = "button"; cancelDelete.textContent = "取消删除"; cancelDelete.hidden = true
    let deletePending = false
    cancelDelete.addEventListener("click", () => { deletePending = false; remove.textContent = "删除"; cancelDelete.hidden = true })
    remove.addEventListener("click", () => { if (!deletePending) { deletePending = true; remove.textContent = "确认删除"; cancelDelete.hidden = false; return }; void run(async () => {
      const result = await window.piSubapp.service.call("delete_record", { expected: item })
      if (!result.ok) { status.textContent = "记录已变化，请刷新后重试。"; await render(); return }
      if (editing?.id === item.id) reset()
      status.textContent = "已删除。"
      await render()
    }) })
    row.append(text, edit, remove, cancelDelete); list.append(row)
  }
}
form.addEventListener("submit", event => { event.preventDefault(); void run(async () => {
  const data = readFields()
  if (editing) {
    const result = await window.piSubapp.service.call("update_record", { expected: editing, data })
    if (!result.ok) { status.textContent = "记录已变化，请重新编辑。"; reset(); await render(); return }
  } else await window.piSubapp.service.call("create_record", data)
  reset(); page = 0; cursors.length = 1; status.textContent = "已保存。"; await render()
}) })
cancel.addEventListener("click", reset)
previous.addEventListener("click", () => { void run(async () => { if (page > 0) { page--; reset(); await render() } }) })
next.addEventListener("click", () => { void run(async () => { if (nextCursor) { cursors[++page] = nextCursor; reset(); await render() } }) })
void run(render)
`

const css = `body{font:16px system-ui,sans-serif;margin:2rem;color:#172033}main{max-width:48rem;margin:auto}label{display:block;margin:1rem 0}input,button{font:inherit;padding:.5rem}input{margin-left:.5rem}button{cursor:pointer}li{margin:1rem 0}li span{display:block;overflow-wrap:anywhere}li button{margin-right:.5rem}[role=status]{min-height:1.5em}\n`
