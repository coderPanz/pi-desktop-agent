import {
  ArrowUp, Blocks, Box, Check, ChevronRight, CircleAlert, CircleEllipsis, Ellipsis, GitBranch,
  Globe, Minimize2, MessageSquare, Paperclip, PanelLeft, Pencil, Pin, Plus,
  RefreshCcw, RotateCcw, Settings, ShieldCheck, Sparkles, Square, TerminalSquare,
  Trash2, X,
} from "lucide-react"

const ICONS = {
  sparkles: Sparkles,
  thinking: CircleEllipsis,
  subapp: Blocks,
  message: MessageSquare,
  plus: Plus,
  branch: GitBranch,
  compress: Minimize2,
  reset: RotateCcw,
  "arrow-up": ArrowUp,
  attachment: Paperclip,
  stop: Square,
  check: Check,
  chevron: ChevronRight,
  tool: TerminalSquare,
  shield: ShieldCheck,
  alert: CircleAlert,
  model: Box,
  refresh: RefreshCcw,
  trash: Trash2,
  more: Ellipsis,
  pin: Pin,
  pencil: Pencil,
  close: X,
  gear: Settings,
  "panel-left": PanelLeft,
  globe: Globe,
} as const

type IconName = keyof typeof ICONS

/** 统一的线性图标；交互控件的名称由外层文字或 aria-label 提供。 */
export function Icon({ name, className = "" }: { readonly name: IconName; readonly className?: string }) {
  const Glyph = ICONS[name]
  return <Glyph className={`size-4 shrink-0 ${className}`} strokeWidth={1.75} aria-hidden="true" focusable="false" />
}
