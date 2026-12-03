import assert from "node:assert/strict"
import type { SubappExtensionManifest } from "@pi/shared-types"
import { validateSubappExtensionManifest } from "../src/main/subapps/extension-manifest.ts"

const manifest: SubappExtensionManifest = { formatVersion: 1, tools: [{ name: "summarize", description: "生成摘要", parameters: { type: "object" }, requiredCapabilities: ["workspace.read"], timeoutMs: 5_000, maxResultBytes: 4_096 }] }
validateSubappExtensionManifest(manifest)
assert.throws(() => validateSubappExtensionManifest({ ...manifest, tools: [...manifest.tools, { ...manifest.tools[0]!, name: "summarize" }] }), /重复/)
console.log("✓ M4 Extension Manifest｜静态 descriptor、限制与重复工具拒绝通过")
