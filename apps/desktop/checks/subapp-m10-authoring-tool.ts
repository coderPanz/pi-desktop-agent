import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolExecutionResult } from "@earendil-works/pi-durable"
import type { SubappPackageManifest } from "@pi/shared-types"
import { createSubappAuthoringExtension } from "../src/main/subapps/authoring-tool.ts"
import { createSubappTemplate } from "../src/main/subapps/authoring-templates.ts"
import { createDeclarativeSubapp } from "../src/main/subapps/authoring-declarative.ts"
import { diagnosticMismatch } from "../src/main/subapps/diagnostic-assertions.ts"
import type { SubappRuntimeDiagnosticResult } from "../src/main/subapps/electron-runtime-adapter.ts"
import type { SubappPlatform } from "../src/main/subapps/platform.ts"

const run = async (): Promise<void> => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m10-author-"))
  try {
    const reactTemplate = await createSubappTemplate(workspace, { packageId: "ui-kit-react", name: "控件", framework: "react" })
    assert.match(await readFile(path.join(workspace, reactTemplate, "ui/index.html"), "utf8"), /pi-controls\.css/)
    assert.match(await readFile(path.join(workspace, reactTemplate, "ui/src/pi-select.tsx"), "utf8"), /export function Select/)
    assert.match(await readFile(path.join(workspace, reactTemplate, "ui/src/pi-icon.tsx"), "utf8"), /export function PiIcon/)
    assert.match(await readFile(path.join(workspace, reactTemplate, "ui/pi-icons.js"), "utf8"), /window\.PiIcons/)
    assert.match(await readFile(path.join(workspace, reactTemplate, "ui/pi-icons-license.txt"), "utf8"), /Lucide Icons/)
    const declarative = await createDeclarativeSubapp(workspace, { packageId: "ui-kit-records", name: "记录", collection: "items", fields: [{ name: "enabled", label: "启用", type: "boolean", required: false }] })
    assert.match(await readFile(path.join(workspace, declarative, "ui/index.html"), "utf8"), /pi-ui/)
    assert.match(await readFile(path.join(workspace, declarative, "ui/pi-controls.css"), "utf8"), /appearance: none/)
    const source = path.join(workspace, "subapps", "demo"); await mkdir(source, { recursive: true })
    const manifest: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, packageId: "author-demo", packageVersion: "1.0.0", name: "Author demo", description: "authoring test", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [] }
    await writeFile(path.join(source, "manifest.json"), JSON.stringify(manifest))
    let opened: string | undefined; let builtSource: string | undefined
    const runtime: SubappRuntimeDiagnosticResult = {
      startup: "loaded", consoleErrors: 0, consoleLocations: [], deniedRequests: 0, storageMode: "temporary", temporaryStorageCapabilities: [], networkMode: "denied", networkFixturesUsed: 0,
      aiMode: "denied", aiFixtureRequests: 0, aiFixturesUsed: 0, uiServiceCalls: 2, uiServiceErrors: 1, uiServiceFailures: [{ method: "get_dashboard", code: "busy" }], uiServiceSettled: true, uiSteps: [{ action: "exists", status: "skipped", code: "previous_step_incomplete" }],
      setupCases: [{ method: "get_dashboard", status: "failed", code: "unexpected_result", hint: "$.generatedAt：值或类型不同。" }], cases: [{ method: "list_records", status: "skipped", code: "setup_incomplete" }],
    }
    const platform = {
      buildInstallCandidate: async (input: { source: string }) => { builtSource = input.source; return { candidateId: "candidate-1", packageHash: "a".repeat(64) } },
      diagnoseSubapp: async () => ({ packageId: "author-demo", runtime }),
    } as unknown as SubappPlatform
    const extension = createSubappAuthoringExtension({ platform, workspaceRoot: workspace, trustedSenderId: () => 1, onCandidate: candidateId => { opened = candidateId } })
    const tool = extension.tools?.find(item => item.name === "prepare_subapp_install")
    assert.ok(tool)
    const result = await tool.execute({ sourceDirectory: "subapps/demo" }, undefined as never, undefined as never)
    assert.match((result.output ?? []).flatMap(content => content.type === "text" ? [content.text] : []).join("\n"), /candidate-1/)
    assert.equal(opened, "candidate-1"); assert.equal(builtSource, source)
    const escaped = await tool.execute({ sourceDirectory: "../escape" }, undefined as never, undefined as never)
    assert.equal(escaped.isError, true)
    assert.match(JSON.stringify(escaped.output), /subapps/)
    await symlink(source, path.join(workspace, "subapps", "linked"))
    const linked = await tool.execute({ sourceDirectory: "subapps/linked" }, undefined as never, undefined as never)
    assert.equal(linked.isError, true)
    assert.match(JSON.stringify(linked.output), /符号链接/)

    assert.deepEqual(diagnosticMismatch({ projects: [], generatedAt: "2026-12-08T00:00:00Z" }, { projects: [], generatedAt: "" }, false), { path: "$.generatedAt", reason: "value" })
    assert.equal(diagnosticMismatch({ projects: [], generatedAt: "2026-12-08T00:00:00Z" }, { projects: [] }, true), undefined)
    assert.deepEqual(diagnosticMismatch({ rows: [{ name: "A" }] }, { rows: [{ name: "B" }] }, true), { path: "$.rows[0].name", reason: "value" })
    assert.deepEqual(diagnosticMismatch({ rows: [1] }, { rows: [] }, true), { path: "$.rows", reason: "array_length" })
    assert.deepEqual(diagnosticMismatch({}, { id: "x" }, true), { path: "$.id", reason: "missing_field" })
    assert.deepEqual(diagnosticMismatch({ secretActualField: "secret" }, {}, false), { path: "$", reason: "extra_fields" })
    assert.deepEqual(diagnosticMismatch({ "secret value": "a" }, { "secret value": "b" }, false), { path: "$[字段]", reason: "value" })

    const diagnose = extension.tools?.find(item => item.name === "diagnose_subapp")
    assert.ok(diagnose)
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const failed: ToolExecutionResult = await diagnose.execute({ sourceDirectory: "subapps/demo", temporaryStorage: true, setupCases: [{ method: "get_dashboard", input: {}, expected: { generatedAt: "" } }] }, undefined as never, undefined as never)
      const output = JSON.stringify(failed.output)
      assert.equal(failed.isError, true)
      assert.match(output, /setupCases\[0\] get_dashboard/)
      assert.match(output, /unexpected_result/)
      assert.match(output, /generatedAt/)
      assert.match(output, /uiSteps\[0\].*skipped/)
      assert.match(output, /页面 Service get_dashboard：busy/)
      assert.match(output, /避免重复刷新和并发请求/)
      assert.match(output, new RegExp(`剩余失败尝试次数：${3 - attempt}`))
    }
    const limited = await diagnose.execute({ sourceDirectory: "subapps/demo" }, undefined as never, undefined as never)
    assert.equal(limited.isError, true)
    assert.match(JSON.stringify(limited.output), /三次运行诊断均未通过/)
    console.log("✓ M10 Authoring Tool｜源码边界、候选确认、动态字段诊断与失败次数限制通过")
  } finally { await rm(workspace, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M10 Authoring Tool 失败", error); process.exitCode = 1 })
