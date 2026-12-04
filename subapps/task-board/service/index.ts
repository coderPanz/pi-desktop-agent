window.piSubapp.service.handle("create_task", async ({ title }: { title: string }) => {
  const task = { id: crypto.randomUUID(), title: title.trim() }
  if (task.title.length === 0) throw new Error("任务名称不能为空。")
  await window.piSubapp.storage.records.put("tasks", task.id, task)
  return task
})

window.piSubapp.service.handle("list_tasks", async () => {
  const records = await window.piSubapp.storage.records.list("tasks")
  return records.map((record: { value: unknown }) => record.value)
})

window.piSubapp.jobs.handle(async (input: Record<string, unknown>, job: { id: string; reportProgress: (progress: { current: number; total?: number }) => Promise<void>; isCancelled: () => boolean }) => {
  if (input["action"] !== "summarize") throw new Error("不支持的后台任务。")
  const records = await window.piSubapp.storage.records.list("tasks")
  if (job.isCancelled()) return
  await job.reportProgress({ current: 0, total: 1 })
  // 使用同一记录键，重复投递只会更新统计结果。
  await window.piSubapp.storage.records.put("summary", "latest", { count: records.length, jobId: job.id })
  if (!job.isCancelled()) await job.reportProgress({ current: 1, total: 1 })
})
