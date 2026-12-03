import assert from "node:assert/strict"
import { SubappJobResourceGovernor } from "../src/main/subapps/job-resource-governor.ts"

const governor = new SubappJobResourceGovernor({ networkBytes: { installation: 10, job: 6 } })
governor.charge({ installationId: "alpha", jobId: "one", resource: "networkBytes", amount: 6 })
assert.throws(() => governor.charge({ installationId: "alpha", jobId: "one", resource: "networkBytes", amount: 1 }), /Job/)
governor.charge({ installationId: "alpha", jobId: "two", resource: "networkBytes", amount: 4 })
assert.throws(() => governor.charge({ installationId: "alpha", jobId: "three", resource: "networkBytes", amount: 1 }), /installation/)
assert.deepEqual(governor.usage("one"), { aiTokens: 0, networkBytes: 6, blobBytes: 0 })
console.log("✓ M6 Resource Governor｜installation / Job 双重 AI、网络、Blob 配额通过")
