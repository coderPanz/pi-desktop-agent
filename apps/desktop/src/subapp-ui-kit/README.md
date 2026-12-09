# 桌面端与 SubApp 控件治理

## 审查范围与处理

- 主应用：模型及对比基线选择使用共享 React Select；安装授权的单选、复选、模型配置、浏览器地址、会话重命名和内联文件编辑使用公共控件样式。聊天输入框保留适合多行输入的专用布局，附件仍由系统文件选择器提供。
- 设置和安装弹窗共用焦点约束、Escape 和焦点恢复；会话操作菜单支持方向键、Home、End 和 Escape。主窗口控件的提示由统一的 Tooltip 层绘制。
- 基础 Web、React、Vue 和声明式模板随源码提供公共样式。React 模板提供与宿主同源的 `pi-select.tsx`；普通 Web 模板提供按需启用的 `pi-controls.js`。任务清单模板也使用基础样式。
- 本机工作区内的 AI 研发工作台、项目任务看板、智能排课台分别迁移其已有下拉框；项目任务看板的日期输入使用自定义日历，旧版任务管理看板的任务编辑和重置使用公共弹窗。它们的源码位于桌面应用数据目录，不属于本仓库。已安装的不可变包不会被这些源码改动自动替换，需按正常候选构建和用户确认流程升级。
- 系统文件选择、宿主的敏感操作确认与原生编辑菜单保留系统能力。第三方远程页面、其他已安装包和未来用户自行创建的页面不受宿主 CSS 自动覆盖；它们需要应用作者主动接入。

部分 SubApp 自身的 `title` 提示仍可能使用系统 Tooltip；普通 Web 控件尚不是所有 HTML 表单行为的通用替代（例如多选、分组选项、任意时间输入）。不同业务弹窗仍有各自布局，尚未全部迁移到单一 Dialog/Popover 组件。项目任务看板和 AI 研发工作台采用白色主题；语义错误提示可保留必要的状态区分。

## 组件用法与约束

React 受控选择：从 `./pi-select` 导入 `Select`，传入 `label`、字符串 `value`、`options: { value, label, disabled? }[]` 和 `onChange(value)`；选项多时可启用 `searchable`。组件支持方向键、Enter、Escape、禁用项、点击外部关闭和空间不足时向上展开。

普通 Web 页面可加载 `pi-controls.css`、`pi-controls.js`，在 `select` 上添加 `data-pi-select`，在文本日期字段上添加 `data-pi-date`，然后调用 `window.PiControls.mount()`。异步更新选项、字段值或禁用状态后调用 `window.PiControls.refresh()`；动态创建的控件可对其父容器再次调用 `mount`。日期格式为 `YYYY-MM-DD`，可按月选择、清空、方向键移动，并校验真实日期与 `min`/`max`。`novalidate` 表单应在提交时显式检查 `checkValidity()`。增强器保持原始字段和 `input`/`change` 事件供现有业务使用，不应直接用于 React/Vue 受控表单。

普通 Web 页面可使用 `await window.PiControls.dialog({ title, message, value, maxLength, confirmLabel })` 打开确认或输入弹窗；提供 `value` 时返回输入文本，否则确认返回 `true`，取消返回 `null`。弹窗支持 Escape、焦点约束与恢复，不代替平台的敏感权限确认。

原生语义输入通过 `.pi-field`、`.pi-choice`、`.pi-switch` 及 `.pi-ui` 样式统一视觉，继续保留浏览器表单与无障碍语义。系统选择文件、粘贴、键盘输入、权限与数据流程不因视觉重构而改变。

## 图标规范

桌面应用使用 Lucide，SubApp 的 `pi-icon.tsx` 和 `pi-icons.js` 从同一版本生成，不依赖网络或额外包。更新 Lucide 后运行 `node apps/desktop/build/generate-subapp-icons.mjs`，提交生成文件及许可；子应用分发时保留 `pi-icons-license.txt`。

默认使用 16px、1.75px 圆角描边和 `currentColor`；密集列表可用 14px，主要入口可用 18–20px。图标与文字留约 6–8px 间距，颜色继承按钮的默认、悬停、选中和禁用状态。图标本身默认隐藏于无障碍树，图标按钮必须有 `aria-label`，易混淆操作附文字或提示。状态颜色仅承载必要的语义。

同一操作保持同一语义：新增用 plus、关闭用 x、删除用 trash、编辑用 edit、刷新用 refresh、工作区用 folder、代码分支用 branch、应用入口用 subapp；附件和发送分别使用回形针与向上箭头。产品标识与表达进度的数据图形不作为通用操作图标替换。

React 使用 `<PiIcon name="plus" />`，名称类型由组件约束；普通 Web 加载 `pi-icons.js`，可使用 `PiIcons.svg("plus")` 获取可信的固定图形，或为占位元素设置 `data-pi-icon="plus"` 后调用 `PiIcons.mount()`。共享样式中 `.pi-icon` 提供默认尺寸。系统文件对话框和隔离的远程第三方页面仍由对应平台或页面负责。

## 验证

- `pnpm check:subapp-ui-controls`：Electron 中检查键盘选择、禁用项、数据绑定、必填状态、动态选项、日历、日期范围、闰年及弹窗焦点与取消。
- `pnpm check:chat-images`：检查聊天图片、模型搜索切换和输入行为。
- `pnpm m10:subapps:authoring-tool`：检查生成模板包含组件资源。
- `pnpm typecheck`、`pnpm lint`、`pnpm build`：检查类型、规范和构建。

上述测试不替代 Windows 实机检查，也不证明第三方应用或每个业务页面均已覆盖。
