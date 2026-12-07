type Task = { id: string; title: string; labels?: string[] }
type TaskMutation = { type: "put"; collection: string; key: string; value: unknown } | { type: "delete"; collection: string; key: string }

const saveTaskChanges = async (expected: Task, actions: TaskMutation[]): Promise<{ ok: boolean; jobId?: string }> => {
  const conditions = [{ collection: "tasks", key: expected.id, exists: true, value: expected }]
  if (window.piSubapp.supports("storage.records.transactionAndEmit")) {
    const result = await window.piSubapp.storage.records.transactionAndEmit(actions, { name: "summary_requested", eventId: crypto.randomUUID(), data: {} }, conditions)
    return result.ok ? { ok: true, jobId: result.jobId } : { ok: false }
  }
  const result = await window.piSubapp.storage.records.conditionalBatch(conditions, actions)
  return { ok: result.ok }
}

window.piSubapp.service.handle("create_task", async ({ title, labels = [] }: { title: string; labels?: string[] }) => {
  const normalizedLabels = [...new Set(labels.map(label => label.trim()).filter(Boolean))]
  const task: Task = { id: crypto.randomUUID(), title: title.trim() }
  if (task.title.length === 0) throw new Error("任务名称不能为空。")
  if (normalizedLabels.length > 0) task.labels = normalizedLabels
  if (!window.piSubapp.supports("storage.records.transaction")) throw new Error("当前宿主不支持记录事务，请升级宿主。")
  const actions = [
    { type: "put", collection: "tasks", key: task.id, value: task },
    ...normalizedLabels.map((label, index) => ({ type: "put", collection: "task_labels", key: `${task.id}:${index}`, value: { ...task, label } })),
    { type: "get", collection: "tasks", key: task.id },
  ]
  const conditions = [{ collection: "tasks", key: task.id, exists: false }]
  const result = window.piSubapp.supports("storage.records.transactionAndEmit")
    ? await window.piSubapp.storage.records.transactionAndEmit(actions, { name: "summary_requested", eventId: task.id, data: {} }, conditions)
    : await window.piSubapp.storage.records.transaction(actions, conditions)
  if (!result.ok) throw new Error("任务编号已存在，请重试。")
  const saved = result.results[result.results.length - 1]?.record?.value as Task | undefined
  if (saved === undefined || saved === null) throw new Error("事务没有返回已保存的任务。")
  return { id: saved.id, title: saved.title, ...("jobId" in result ? { jobId: result.jobId } : {}) }
})

window.piSubapp.service.handle("list_tasks", async () => {
  const records = await window.piSubapp.storage.records.list("tasks")
  return records.map((record: { value: Task }) => ({ id: record.value.id, title: record.value.title }))
})

window.piSubapp.service.handle("query_tasks", async ({ label, after }: { label?: string; after?: string }) => {
  if (!window.piSubapp.supports("storage.records.query")) throw new Error("当前宿主不支持分页查询，请升级宿主。")
  const selectedLabel = label?.trim()
  const page = await window.piSubapp.storage.records.query(selectedLabel ? "task_labels" : "tasks", {
    limit: 10,
    ...(after ? { after } : {}),
    ...(selectedLabel ? { filters: [{ field: "label", equals: selectedLabel }] } : {}),
  })
  const items = page.records.map((record: { value: Task }) => ({
    id: record.value.id,
    title: record.value.title,
    ...(record.value.labels ? { labels: record.value.labels } : {}),
  }))
  return { items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
})

window.piSubapp.service.handle("update_task", async ({ expected, title, labels }: { expected: Task; title: string; labels: string[] }) => {
  if (!window.piSubapp.supports("storage.records.conditionalBatch")) throw new Error("当前宿主不支持条件批量写入。")
  const normalizedLabels = [...new Set(labels.map(label => label.trim()).filter(Boolean))]
  const task: Task = { id: expected.id, title: title.trim() }
  if (!task.title) throw new Error("任务名称不能为空。")
  if (normalizedLabels.length) task.labels = normalizedLabels
  const oldRelations: TaskMutation[] = (expected.labels ?? []).map((_label, index) => ({ type: "delete", collection: "task_labels", key: `${task.id}:${index}` }))
  const newRelations: TaskMutation[] = normalizedLabels.map((label, index) => ({ type: "put", collection: "task_labels", key: `${task.id}:${index}`, value: { ...task, label } }))
  return await saveTaskChanges(expected, [...oldRelations, { type: "put", collection: "tasks", key: task.id, value: task }, ...newRelations])
})

window.piSubapp.service.handle("delete_task", async ({ expected }: { expected: Task }) => {
  if (!window.piSubapp.supports("storage.records.conditionalBatch")) throw new Error("当前宿主不支持条件批量写入。")
  return await saveTaskChanges(expected, [
    ...((expected.labels ?? []).map((_label, index): TaskMutation => ({ type: "delete", collection: "task_labels", key: `${expected.id}:${index}` }))),
    { type: "delete", collection: "tasks", key: expected.id },
  ])
})

window.piSubapp.jobs.handle(async (input: Record<string, unknown>, job: { id: string; reportProgress: (progress: { current: number; total?: number }) => Promise<void>; isCancelled: () => boolean }) => {
  const event = input["event"] as { name?: unknown } | undefined
  if (input["action"] !== "summarize" && event?.name !== "summary_requested") throw new Error("不支持的后台任务。")
  const records = await window.piSubapp.storage.records.list("tasks")
  if (job.isCancelled()) return
  await job.reportProgress({ current: 0, total: 1 })
  // 使用同一记录键，重复投递只会更新统计结果。
  await window.piSubapp.storage.records.put("summary", "latest", { count: records.length, jobId: job.id })
  if (!job.isCancelled()) await job.reportProgress({ current: 1, total: 1 })
})
