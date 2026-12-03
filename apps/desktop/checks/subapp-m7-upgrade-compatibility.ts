import assert from "node:assert/strict"
import type { SubappPackageManifest } from "@pi/shared-types"
import { assertSubappUpgradeCompatibility } from "../src/main/subapps/upgrade-compatibility.ts"

const current: SubappPackageManifest = { formatVersion: 1, apiVersion: 1, minimumHostVersion: "0.1.0", storageSchemaVersion: 2, packageId: "upgradeable", packageVersion: "1.0.0", name: "Upgrade", description: "升级", ui: { entry: "ui/index.html" }, service: { entry: "service/index.js" }, capabilities: [] }
assert.doesNotThrow(() => assertSubappUpgradeCompatibility({ current, next: { ...current, packageVersion: "1.1.0", storageSchemaVersion: 3 }, hostVersion: "0.2.0", currentStorageSchemaVersion: 2 }))
assert.throws(() => assertSubappUpgradeCompatibility({ current, next: { ...current, packageVersion: "1.1.0", storageSchemaVersion: 1 }, hostVersion: "0.2.0", currentStorageSchemaVersion: 2 }), /schema/)
assert.throws(() => assertSubappUpgradeCompatibility({ current, next: { ...current, packageVersion: "1.1.0", minimumHostVersion: "9.0.0" }, hostVersion: "0.2.0", currentStorageSchemaVersion: 2 }), /最低版本/)
console.log("✓ M7 Upgrade Compatibility｜API、Host、storage schema 升级门通过")
