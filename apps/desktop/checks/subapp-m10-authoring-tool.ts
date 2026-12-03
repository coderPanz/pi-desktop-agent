import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { SubappPackageManifest } from "@pi/shared-types"
import { createSubappAuthoringExtension } from "../src/main/subapps/authoring-tool.ts"
import type { SubappPlatform } from "../src/main/subapps/platform.ts"

const run = async (): Promise<void> => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m10-author-"))
  try {
    const source = path.join(workspace, "subapps", "demo"); await mkdir(source, { recursive: true })
    const manifest: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, packageId: "author-demo", packageVersion: "1.0.0", name: "Author demo", description: "authoring test", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [] }
    await writeFile(path.join(source, "manifest.json"), JSON.stringify(manifest))
    let opened: string | undefined; let builtSource: string | undefined
    const platform = { buildInstallCandidate: async (input: { source: string }) => { builtSource = input.source; return { candidateId: "candidate-1", packageHash: "a".repeat(64) } } } as unknown as SubappPlatform
    const tool = createSubappAuthoringExtension({ platform, workspaceRoot: workspace, trustedSenderId: () => 1, onCandidate: candidateId => { opened = candidateId } }).tools?.[0]
    assert.ok(tool)
    const result = await tool.execute({ sourceDirectory: "subapps/demo" }, undefined as never, undefined as never)
    assert.match((result.output ?? []).flatMap(content => content.type === "text" ? [content.text] : []).join("\n"), /candidate-1/)
    assert.equal(opened, "candidate-1"); assert.equal(builtSource, source)
    await assert.rejects(async () => await tool.execute({ sourceDirectory: "../escape" }, undefined as never, undefined as never), /subapps/)
    await symlink(source, path.join(workspace, "subapps", "linked"))
    await assert.rejects(async () => await tool.execute({ sourceDirectory: "subapps/linked" }, undefined as never, undefined as never), /符号链接/)
    console.log("✓ M10 Authoring Tool｜workspace scope、Host candidate 与主窗口确认事件通过")
  } finally { await rm(workspace, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M10 Authoring Tool 失败", error); process.exitCode = 1 })
