import assert from "node:assert/strict"

import { SubappAiQuotaError, SubappAiRunGovernor } from "../src/main/subapps/ai-run-governor.ts"

const governor = new SubappAiRunGovernor({ maxConcurrentPerInstallation: 1, maxChargedTokensPerInstallation: 10, maxDurationMs: 1_000 })
const first = governor.acquire("alpha", "default")
assert.equal(governor.usage("alpha").active, 1)
assert.throws(() => governor.acquire("alpha", "workspace"), SubappAiQuotaError)
first.close(7)
assert.deepEqual(governor.usage("alpha"), { active: 0, chargedTokens: 7 })
const second = governor.acquire("alpha", "workspace")
second.close(3)
assert.throws(() => governor.acquire("alpha", "task"), SubappAiQuotaError)
console.log("✓ M3 AI Governor｜installation 并发、token 与 session 隔离配额通过")
