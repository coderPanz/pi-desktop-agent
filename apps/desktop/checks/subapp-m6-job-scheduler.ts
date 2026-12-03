import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { SubappJobScheduler } from "../src/main/subapps/job-scheduler.ts"

const waitFor = async (predicate: () => Promise<boolean>): Promise<void> => {
  for (let attempt = 0; attempt < 500; attempt += 1) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
  throw new Error("等待 Job 状态超时。")
}

const run = async (): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subapp-m6-jobs-"))
  try {
    let failureCalls = 0
    const scheduler = new SubappJobScheduler({ dataRoot: root, concurrency: 1, executor: { async execute(job) { if (job.input["fail"] === true) { failureCalls += 1; throw new Error("expected") }; await new Promise(resolve => setTimeout(resolve, 20)) } } })
    const first = await scheduler.enqueue({ installationId: "alpha", trigger: "manual", input: { secret: "must-not-audit" } })
    const second = await scheduler.enqueue({ installationId: "alpha", trigger: "event", input: { fail: true } })
    await waitFor(async () => (await scheduler.get(first.jobId))?.state === "succeeded" && (await scheduler.get(second.jobId))?.state === "failed")
    assert.equal((await scheduler.get(second.jobId))?.error?.code, "job_failed")
    assert.equal(failureCalls, 2)
    const queued = await scheduler.enqueue({ installationId: "alpha", trigger: "schedule" })
    await scheduler.cancel(queued.jobId)
    await waitFor(async () => (await scheduler.get(queued.jobId))?.state === "cancelled")
    const timeoutScheduler = new SubappJobScheduler({ dataRoot: path.join(root, "timeout"), maxRuntimeMs: 5, executor: { async execute() { await new Promise(resolve => setTimeout(resolve, 30)); throw new Error("aborted") } } })
    const timedOut = await timeoutScheduler.enqueue({ installationId: "beta", trigger: "manual" })
    await waitFor(async () => (await timeoutScheduler.get(timedOut.jobId))?.state === "failed")
    assert.equal((await timeoutScheduler.get(timedOut.jobId))?.error?.code, "job_timeout")
    const returningScheduler = new SubappJobScheduler({ dataRoot: path.join(root, "timeout-return"), maxRuntimeMs: 5, executor: { async execute() { await new Promise(resolve => setTimeout(resolve, 30)) } } })
    const returning = await returningScheduler.enqueue({ installationId: "beta", trigger: "manual" })
    await waitFor(async () => (await returningScheduler.get(returning.jobId))?.state === "failed")
    assert.equal((await returningScheduler.get(returning.jobId))?.error?.code, "job_timeout")
    let releaseJob: (() => void) | undefined
    const blockedScheduler = new SubappJobScheduler({ dataRoot: path.join(root, "blocked"), executor: { async execute() { await new Promise<void>(resolve => { releaseJob = resolve }) } } })
    const blocked = await blockedScheduler.enqueue({ installationId: "beta", trigger: "manual" })
    await waitFor(async () => releaseJob !== undefined)
    await blockedScheduler.cancel(blocked.jobId)
    await assert.rejects(async () => await blockedScheduler.reportProgress(blocked.jobId, { current: 1 }), /仅运行中/)
    releaseJob!()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal((await blockedScheduler.get(blocked.jobId))?.state, "cancelled")
    await assert.rejects(async () => await blockedScheduler.get("../outside"), /Job ID 格式无效/)
    let ready = false
    const recoveryScheduler = new SubappJobScheduler({ dataRoot: path.join(root, "recovery"), canExecute: async () => ready, executor: { async execute() {} } })
    const waiting = await recoveryScheduler.enqueue({ installationId: "beta", trigger: "manual" })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal((await recoveryScheduler.get(waiting.jobId))?.state, "queued")
    assert.equal((await recoveryScheduler.get(waiting.jobId))?.attempt, 0)
    ready = true
    await recoveryScheduler.recover()
    await waitFor(async () => (await recoveryScheduler.get(waiting.jobId))?.state === "succeeded")
    const audit = await readFile(path.join(root, "subapps", "audit", "jobs.jsonl"), "utf8")
    assert.match(audit, /"state":"succeeded"/)
    assert.doesNotMatch(audit, /must-not-audit/)
    console.log("✓ M6 Job Scheduler｜持久化队列、并发、失败与取消通过")
  } finally { await rm(root, { recursive: true, force: true }) }
}
void run().catch(error => { console.error("M6 Job Scheduler 失败", error); process.exitCode = 1 })
