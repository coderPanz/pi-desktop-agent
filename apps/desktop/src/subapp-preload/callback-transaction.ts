import type { SubappCallbackEventTransactionResult, SubappCallbackTransaction, SubappCallbackTransactionResult, SubappRecordPage, SubappRecordQuery, SubappSdkOperation, SubappStorageTransactionAction, SubappTransactionalEvent } from "@pi/shared-types"

type Invoke = <T>(operation: SubappSdkOperation, payload: Record<string, unknown>) => Promise<T>
type StagedValue = { exists: false } | { exists: true; value: unknown }

/** 回调在应用环境执行；Host 仅在版本未变化时提交已暂存写入。 */
const runCallbackTransactionCore = async <T, R>(invoke: Invoke, callback: (transaction: SubappCallbackTransaction) => T | Promise<T>, commit: (revision: number, actions: readonly SubappStorageTransactionAction[], value: T) => Promise<SubappCallbackTransactionResult<R>>): Promise<SubappCallbackTransactionResult<R>> => {
  if (typeof callback !== "function") throw new Error("存储事务需要回调函数。")
  const revision = await invoke<number>("storage.transaction.callback.version", {})
  const actions: SubappStorageTransactionAction[] = []
  const kv = new Map<string, StagedValue>()
  const records = new Map<string, StagedValue>()
  let open = true
  let calls = 0
  let pending = 0
  let conflicted = false
  const enter = (...keys: string[]): void => {
    if (!open) throw new Error("存储事务已结束。")
    if (keys.some(key => typeof key !== "string" || key.length === 0 || key.length > 256 || key.includes("\u0000"))) throw new Error("存储事务键无效。")
    calls += 1
    if (calls > 100) throw new Error("存储事务最多允许 100 次操作。")
  }
  const append = (action: SubappStorageTransactionAction): void => {
    const candidate = [...actions, action]
    if (new TextEncoder().encode(JSON.stringify({ conditions: [], actions: candidate })).byteLength > 64 * 1024) throw new Error("存储事务写入超过 64 KiB。")
    actions.push(action)
  }
  const get = async <V>(operation: SubappSdkOperation, payload: Record<string, unknown>): Promise<V> => {
    pending += 1
    try { return await invoke<V>(operation, payload) } finally { pending -= 1 }
  }
  const recordKey = (collection: string, key: string): string => JSON.stringify([collection, key])
  const transaction: SubappCallbackTransaction = Object.freeze({
    kv: Object.freeze({
      get: async (key: string): Promise<unknown> => {
        enter(key)
        const staged = kv.get(key)
        if (staged !== undefined) return staged.exists ? structuredClone(staged.value) : undefined
        return await get("storage.kv.get", { key })
      },
      set: (key: string, value: unknown): void => {
        enter(key)
        const copy: unknown = structuredClone(value)
        append({ type: "kv.set", key, value: copy })
        kv.set(key, { exists: true, value: copy })
      },
      delete: (key: string): void => {
        enter(key)
        append({ type: "kv.delete", key })
        kv.set(key, { exists: false })
      },
    }),
    records: Object.freeze({
      get: async (collection: string, key: string): Promise<{ key: string; value: unknown } | undefined> => {
        enter(collection, key)
        const staged = records.get(recordKey(collection, key))
        if (staged !== undefined) return staged.exists ? { key, value: structuredClone(staged.value) } : undefined
        return await get("storage.records.get", { collection, key })
      },
      query: async (collection: string, options: SubappRecordQuery = {}): Promise<SubappRecordPage> => {
        enter(collection)
        const result = await get<{ ok: true; page: SubappRecordPage } | { ok: false }>("storage.transaction.callback.query", { revision, actions: [...actions], collection, options })
        if (!result.ok) { conflicted = true; throw new Error("存储事务期间数据已变化。") }
        return result.page
      },
      put: (collection: string, key: string, value: unknown): void => {
        enter(collection, key)
        const copy: unknown = structuredClone(value)
        append({ type: "put", collection, key, value: copy })
        records.set(recordKey(collection, key), { exists: true, value: copy })
      },
      delete: (collection: string, key: string): void => {
        enter(collection, key)
        append({ type: "delete", collection, key })
        records.set(recordKey(collection, key), { exists: false })
      },
    }),
  })
  try {
    const value = await callback(transaction)
    if (pending > 0) throw new Error("存储事务回调结束前必须等待所有读取。")
    if (conflicted) return { ok: false, reason: "conflict" }
    open = false
    return await commit(revision, actions, value)
  } catch (error) {
    if (conflicted) return { ok: false, reason: "conflict" }
    throw error
  } finally { open = false }
}

export const runCallbackTransaction = async <T>(invoke: Invoke, callback: (transaction: SubappCallbackTransaction) => T | Promise<T>): Promise<SubappCallbackTransactionResult<T>> =>
  await runCallbackTransactionCore(invoke, callback, async (revision, actions, value) => {
    const result = await invoke<{ ok: boolean }>("storage.transaction.callback.commit", { revision, actions })
    return result.ok ? { ok: true, value } : { ok: false, reason: "conflict" }
  })

export const runCallbackTransactionAndEmit = async (invoke: Invoke, callback: (transaction: SubappCallbackTransaction) => SubappTransactionalEvent | Promise<SubappTransactionalEvent>): Promise<SubappCallbackEventTransactionResult> => {
  const result = await runCallbackTransactionCore(invoke, callback, async (revision, actions, event) => {
    const committed = await invoke<{ ok: true; jobId: string } | { ok: false }>("storage.transaction.callback.commitAndEmit", { revision, actions, event })
    return committed.ok ? { ok: true, value: committed.jobId } : { ok: false, reason: "conflict" }
  })
  return result.ok ? { ok: true, jobId: result.value } : result
}
