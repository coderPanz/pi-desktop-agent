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
