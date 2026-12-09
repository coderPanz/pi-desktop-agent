import { ActionMenu, ActionMenuItem } from "./ActionMenu.tsx"

export type ConversationMenuProps = {
  /** 触发按钮的位置（视口坐标）：菜单贴在它右下方。 */
  readonly anchor: DOMRect
  readonly pinned: boolean
  /** 运行中的会话与根会话不给删除入口。 */
  readonly deletable: boolean
  /** 禁用时显示的原因：禁用的 `<button>` 不会弹 `title`，原因得画出来。 */
  readonly deleteBlockedReason?: string
  readonly onDelete: () => void
  readonly onPin: () => void
  readonly onRename: () => void
  readonly onClose: () => void
}

/** 会话行右侧的操作菜单。 */
export function ConversationMenu({ anchor, pinned, deletable, deleteBlockedReason, onDelete, onPin, onRename, onClose }: ConversationMenuProps) {
  return (
    <ActionMenu anchor={anchor} height={116} label="会话操作" triggerSelector="[data-conversation-menu]" align="end" onClose={onClose}>
      <ActionMenuItem
        icon="trash"
        label="删除"
        danger
        disabled={!deletable}
        note={deletable ? undefined : (deleteBlockedReason ?? "不可删除")}
        hint={deletable ? "从库里彻底删除，不可恢复" : (deleteBlockedReason ?? "这个会话不能删除")}
        onClick={onDelete}
      />
      <ActionMenuItem
        icon="pin"
        label={pinned ? "取消置顶" : "置顶"}
        hint={pinned ? "取消后按活跃时间排" : "排到「最近」最前面"}
        onClick={onPin}
      />
      <ActionMenuItem icon="pencil" label="重命名" hint="改侧栏显示的名字" onClick={onRename} />
    </ActionMenu>
  )
}
