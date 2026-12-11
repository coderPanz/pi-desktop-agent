import { useEffect, useState, useSyncExternalStore } from "react"
import type { ConversationId } from "@pi/shared-types"

import { invoke } from "../ipc.ts"
import { conversationAncestors } from "../lib/conversationTree.ts"
import type { ChatDrafts } from "../lib/chatDrafts.ts"
import type { HostHandle } from "./useHost.ts"

/** 会话选择、草稿和侧栏树的操作；列表本身仍由 useHost 持有。 */
export function useConversationNavigation(host: HostHandle, run: (label: string, action: () => Promise<void>) => Promise<unknown>, onReturnToConversation: () => void, drafts: ChatDrafts) {
  const [selected, setSelected] = useState<ConversationId>()
  const [collapsed, setCollapsed] = useState<ReadonlySet<ConversationId>>(new Set())
  useSyncExternalStore(drafts.subscribePresence, drafts.getPresenceVersion)

  /**
   * 起始会话：等列表拉到之后再选，优先宿主给的起始会话（正常就是根会话），
   * 但它可能已经被删掉——那就退到「最近」的第一条；一条都没有就留空，等用户点「新建会话」。
   */
  useEffect(() => {
    if (selected !== undefined || !host.loaded) return
    const bootstrap = host.info?.rootConversationId
    const exists = bootstrap !== undefined && host.conversations.some((item) => item.id === bootstrap)
    setSelected(exists ? bootstrap : host.conversations[0]?.id)
  }, [host.loaded, host.info, host.conversations, selected])

  // 选中的会话必须在树里看得见：父链一律展开
  useEffect(() => {
    const ancestors = conversationAncestors(host.conversations, selected)
    if (ancestors.length === 0) return
    setCollapsed((current) => {
      if (!ancestors.some((id) => current.has(id))) return current
      const next = new Set(current)
      for (const id of ancestors) next.delete(id)
      return next
    })
  }, [host.conversations, selected])

  const current = host.conversations.find(item => item.id === selected)
  const draftOpen = current !== undefined && current.title === undefined
  const recent = host.conversations.filter(item => item.title !== undefined || drafts.hasContent(item.id))

  const create = (): void => {
    // 从工坊返回并新建/继续会话。
    onReturnToConversation()
    // 已经有一个还没说话的草稿：二次点击直接忽略（按钮不置灰，只是不再新建）
    if (draftOpen) return
    void run("新建", async () => {
      const created = await invoke("conv.create", {})
      await host.refresh()
      setSelected(created.conversationId)
    })
  }

  /**
   * 切会话时仅清理没有输入内容的新会话；有草稿的会话保留并显示在「最近」。
   */
  const select = (id: ConversationId): void => {
    onReturnToConversation()
    if (id === selected) return
    const draftId =
      current !== undefined &&
      current.title === undefined &&
      !drafts.hasContent(current.id) &&
      current.id !== host.info?.rootConversationId
        ? current.id
        : undefined
    // 先切走再异步清理，避免删除请求在途时用户仍能向旧会话输入。
    setSelected(id)
    if (draftId === undefined) return
    void run("切换", async () => {
      await invoke("conv.delete", { conversationId: draftId })
      drafts.delete(draftId)
      await host.refresh()
    })
  }

  // 当前会话被删除后，由初始化逻辑选择剩余会话。
  const remove = (id: ConversationId): void => {
    void run("删除", async () => {
      await invoke("conv.delete", { conversationId: id })
      drafts.delete(id)
      // 先把列表刷新掉，再清空选中：反过来的话「起始会话」那个 effect 会拿旧列表把删掉的会话又选回来
      await host.refresh()
      // 删的是当前这条（可能就是根会话）：交给那个 effect 重新挑一条
      if (id === selected) setSelected(undefined)
    })
  }

  // 重命名：主进程写进 app.title，回来后重拉列表（标题在列表里）
  const rename = (id: ConversationId, title: string): void => {
    void run("重命名", async () => {
      await invoke("conv.rename", { conversationId: id, title })
      await host.refresh()
    })
  }

  // 置顶 / 取消置顶：只改「最近」的排序偏好
  const pin = (id: ConversationId, pinned: boolean): void => {
    void run(pinned ? "置顶" : "取消置顶", async () => {
      await invoke("conv.pin", { conversationId: id, pinned })
      await host.refresh()
    })
  }

  // 折叠/展开一行的子会话
  const toggle = (id: ConversationId): void => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return { selected, collapsed, draftOpen, recent, create, select, remove, rename, pin, toggle }
}
