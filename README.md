# Pi Agent Desktop

本机 Agent 工作台：对话、工具执行、界面状态全部落在本机一个可恢复的存储里。
模型在你自己的文件与命令上干活，而你能随时打断、重启、追溯。

- **不是聊天外壳**：每次回答、每次工具调用都是已写入库状态；进程被杀之后能接着跑。
- **不是云端 Agent**：只做本机文件、本机 shell、本地知识库三件事；副作用由你审批。
- **不是封闭产品**：预留三个定制面——扩展（工具/Task/Hook）、文档（`app.*` 业务状态）、UI。

> 架构与决策：[tech.md](./docs/知识中心/技术方案.md) ｜ 路线图：[ROADMAP.md](./docs/知识中心/ROADMAP.md) ｜ 工程约定：[AGENT.md](./AGENT.md) ｜ 变更：[CHANGELOG.md](./CHANGELOG.md)

## 现在能用什么

| 能力 | 状态 |
|---|---|
| 终端交互（发消息 / 中断 / 排队 / 分叉 / 重置 / 压缩 / 诊断） | ✅ `pnpm cli` |
| 持久化与重启恢复（SQLite + WAL） | ✅ 普通重启及本地模型下的真实进程强杀恢复已验证；未完成模型请求可能重新发起，未知结果的旧写入/bash 调用不自动重放 |
| 帧协议与副本同步（`FrameHub` → `ViewFrame` / `ViewSnapshot`） | ✅ CLI 与桌面均已接入 |
| 契约（IPC / 推送 / 错误码 / `app.*` 文档） | ✅ 代码里，见 `packages/shared-types`、`packages/shared-docs` |
| 工具（读 / 列目录 / 检索 / 写 / 改 / bash + 三档审批） | ✅ `coding` 扩展：`read` `list_dir` `grep` `glob` `write` `edit` `bash`，CLI 与桌面均可审批 |
| 桌面接线（Harness / IPC / 帧推送 / 审批） | ✅ root 会话已跑通真实模型与工具审批 |
| 聊天界面（消息、工具卡、审批、排队、流式、Markdown） | ✅ Apple 风格浅色工作区；代码块用 Shiki 高亮（带语言标签与复制）；状态刷新与体验细节待补 |
| 会话管理 | ✅ 桌面侧栏支持新建、删除、置顶和重命名；「最近」按活跃时间倒序，按分叉关系显示为可折叠的树。终端另支持分叉、手动压缩和重置；删除是物理删除（不可恢复） |
| 默认启动 / 新建会话 / 终态失败提示 | ✅ 开发目录加载 `.env`，新建默认使用 root 模型，终态失败可跨重启展示 |
| 模型设置与密钥 | ✅ 环境变量优先；其次应用内配置。密钥经 Electron safeStorage 加密存 `userData`，不落 SQLite、不回显；可在输入框切换当前会话的模型与思考强度，保存的默认配置只影响新会话 |

主进程持有 `HarnessHost`，渲染进程通过 `window.pi.invoke` 走 IPC、靠推送拿已提交状态。
CLI 与桌面共用 `@pi/core`。默认对话链路、宿主失效处理、强杀恢复与模型设置已接入；安装包验收仍见 ROADMAP。

## 快速开始

```bash
pnpm install                                  # 首次会下载 Electron 二进制（见「故障排查」）
cp .env.example .env                          # 填 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL / ANTHROPIC_MODEL

pnpm cli                                      # 终端交互，数据落在 ./.data
pnpm cli --memory                             # 内存库，不写文件（验收与排障用）
pnpm cli --data-dir /tmp/pi-demo              # 指定数据根
PI_DATA_DIR=/tmp/pi-demo pnpm dev             # 桌面自动读根目录 .env，指定独立数据根
pnpm build && pnpm start                      # 桌面构建产物，同样自动加载 .env
pnpm cli -p "看一下 package.json 有哪些脚本"    # 一次性提问后退出
```

引擎要求：Node `>=22.19.0`、pnpm `>=10`（`packageManager: pnpm@10.30.3`）。

### 终端命令

```
/new            新建会话          /list           列出会话
/switch <id>    切换会话          /fork           从最新条目分叉
/abort          中断当前回答      /reset [说明]   清空上下文
/compact [说明] 压缩上下文        /inspect        打印诊断摘要
/help           帮助             /quit           退出（Ctrl+D 同效）
```

`Ctrl+C` 只中断当前回答，不退出进程。其他输入一律作为消息提交给模型。

### 会话上下文压缩

桌面会话在每次生成前估算上下文用量，接近模型上下文窗口时自动压缩较早的对话，保留近期内容；较早触发时在后台压缩，更接近上限时先压缩再生成。压缩生成摘要供模型使用，原始历史仍保存在会话中；失败时界面会提示。当前网关模型的上下文窗口统一配置为 128,000 tokens，自定义模型的实际窗口可能不同。

### 工具与审批

模型能用的工具：`read`、`list_dir`、`grep`、`glob`、`write`、`edit`、`apply_patch`、`git_commit`、`bash`。

`apply_patch` 一次改多个文件：每项给 `edits`（片段替换，`oldText` 必须唯一命中）或 `content`（整文件写入）。
先全批校验再落盘（写临时文件 + 统一 rename），任何一项失败都不会写入任何文件；rename 阶段失败会回滚。
工具只返回改了哪些文件，具体 diff 由「本轮改动」卡片统一用 git 现算。

`git_commit` 提交指定文件：**必须显式给 `paths`**，只提交点名的那些文件——不会把工作区里
你手头未提交的改动一起带走；不 push、不 amend。

### 项目上下文

`coding` 扩展会把工作区的约定注入 system prompt（每次请求前渲染，不落库）：

- `AGENTS.md`（截到 4000 字，模型需要全文可自己 `read`）
- `package.json` 的项目名与脚本（最多 20 条，提示「用 bash 执行」）
- 顶层结构（最多 40 项，跳过 `node_modules`/`.git`/构建产物）

另外会探测**提交规范**并一并注入：

1. 有 `commitlint` 配置，或最近 50 条提交里过半是 `type(scope): …` → 按 Conventional Commits 提示，并给一条示例
2. `CONTRIBUTING.md` / `.github/CONTRIBUTING.md` / `COMMIT_CONVENTION.md` 里与提交相关的行 → 摘录最多 8 行
3. 都没有 → 用内置通用规范（标题 ≤50 字、空行写原因、中文、不用 emoji、一次只做一件事）

按文件 mtime 缓存（提交规范 60 秒一次），改了约定下次请求就生效；工作区什么都没有时不注入（不占上下文）。

`grep` / `glob` 是只读检索：只遍历工作区（跳过 `node_modules`、`.git`、构建产物与软链）、
跳过二进制与超大文件，默认按字面子串匹配（`regex: true` 才当正则）。它们与 `read`/`list_dir` 一样直接放行，
崩溃后可安全重跑。会遵守工作区**根** `.gitignore` 的常见规则（注释、目录、名字、锚定路径、`*`/`**`/`?`）；
**不支持 `!` 取反**，嵌套 `.gitignore` 不生效——这类情况按“多扫”处理，不会漏扫。

检索有上限：最多 **2 万个文件 / 5 秒遍历**、单文件 512KB、200 条结果；被截断时会在 `diagnostics` 里说明。

工作区（`<数据根>/workspace`）是工具的根目录：相对路径按它解析，`read`/`list_dir`/`write`/`edit` 的路径必须落在它里面（越界路径与指向外面的软链一律拒绝），`bash` 的起点 cwd 也是它。

`bash` 再叠一层**内核沙箱**（macOS Seatbelt，`packages/core/src/agent/sandbox.ts`）：命令的整棵进程树都跑在
`sandbox-exec` 的策略下——写只允许工作区与临时目录，网络默认拒绝，`cd ..` 后再写、`sh -c 'sh -c …'`、
通过软链绕出去都会被内核拒掉（`Operation not permitted`）。开关：`PI_SANDBOX=seatbelt|off`（macOS 默认开）、
`PI_SANDBOX_NET=allow`（默认 deny）。沙箱不可用（缺 `sandbox-exec`）时**拒绝执行 bash**，不静默降级。
命令环境只继承 PATH、HOME、语言、临时目录等运行变量，不继承宿主模型 API Key、云凭证、代理或解释器启动钩子；
PATH 会在系统目录后补常见安装位置（Homebrew、`~/.local/bin`、nvm/fnm 各版本、`~/Library/pnpm` 等，只取真实存在的目录），
这样从 Finder 启动的打包应用也能找到 `node` / `pnpm`，但**不执行任何 rc 脚本**；
此过滤在 `PI_SANDBOX=off` 时也保留。Seatbelt 使用非登录 shell（zsh 加 `-f`），不自动加载用户登录配置。
读取额外屏蔽 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.azure`、`~/.kube`、`~/.config/gcloud`、`~/.config/gh`
及 `.env` / `.env.*`（普通 `.env.example` 除外）；凭证目录软链的真实目标也屏蔽。
因此 git/云工具不能直接借用这些本机登录态，`PI_SANDBOX_NET=allow` 也不会解除读取限制。
方案与边界见 [`docs/沙箱方案.md`](docs/沙箱方案.md)。

审批分三档：

| 档 | 工具 | 行为 |
|---|---|---|
| `allow` | `read`、`list_dir`、`grep`、`glob`、工作区内 `write` / `edit` / `apply_patch`、**绝大多数 bash 命令** | 直接执行 |
| `ask` | **非 git 工作区里的递归删除**（`rm -r` / `rm -rf` / `git clean -fd`） | 终端提示 `审批请求：… 允许这一次执行吗？[y/N]`，输 `y` 放行 |
| `deny` | 抹盘、关机、根级删除、fork 炸弹 | 不执行，给模型一条拒绝说明 |

**coding 流程默认全信任**：`write` / `edit` / `apply_patch` 与绝大多数 `bash` 命令都不再逐个弹审批，
改完由用户 review（「本轮改动」卡片 + 按文件撤销）。

放宽的只是「问不问人」，边界没变：

- 路径仍按工作区校验，工作区外写入照样被拒（绝对路径、`..` 逃逸实测拒绝）
- `bash` 仍在内核沙箱里：写只到工作区与临时目录、网络默认拒绝、凭证目录读取被屏蔽
- **灾难性命令一律拒绝**：`rm -rf /`、`rm -rf ~`、`sudo`/`doas`/`su`、关机重启、抹盘格式化、fork 炸弹
- **非 git 工作区里的递归删除**（`rm -r` / `rm -rf` / `git clean -fd`）仍会问一次——
  那里没有 git 基线，「本轮改动」卡片和撤销都救不回来

需要恢复逐个确认时：`trustWorkspaceWrites: false`（写文件）、`trustBash: false`（bash 回到只读白名单）。

非交互（管道输入、`-p`、`pnpm smoke`）时 `ask` 一律按**拒绝**处理：没人能回答的问题不该假装有人回答。

## 命令一览

| 命令 | 作用 |
|---|---|
| `pnpm cli` | 终端入口（无 Electron） |
| `pnpm smoke` | 端到端冒烟：真实装配 + 跑几条 REPL 命令，不联网、不需要凭证 |
| `pnpm typecheck` | 两套 tsconfig：Node 侧（packages + cli）+ desktop 侧（含 renderer） |
| `pnpm lint` | ESLint，含两条导入边界 |
| `pnpm gate` | 存储门禁：Electron 内置 Node 版本 + `node:sqlite` 真实建库读写 |
| `pnpm dev` | Vite dev server + esbuild watch + 拉起 Electron |
| `pnpm build` | 构建 `dist/{main,preload,renderer}` |
| `pnpm start` | 跑已构建产物（需先 `build`） |
| `pnpm package` | electron-builder 出 dmg/nsis（需要网络下载工具） |
| `pnpm package:dir` | 只出未压缩 `.app`，约 2 分钟，适合开发与验收 |

### 本轮改动卡片

每次提交后，消息列表末尾会出现「本轮改动」卡片：

- git 仓库：显示 `N 个文件 +x −y`，展开看文件行，**点某个文件才拉 patch**（diff 现算，不落盘）
- 非 git 仓库：列出本轮触达的路径，并提示「当前工作区不在 git 仓库，无法显示 diff」
- 点文件名即进入**内联编辑态**（读出来就能改），停止输入约 1 秒自动保存（连续打字 5 秒强制落盘一次，
  内容没变不写）；`>512KB` 的文件不自动保存，改为 `⌘S` 手动保存；再点一次收起。
  只允许工作区内、文本、≤2MB；自动保存用 mtime 做乐观锁，磁盘被 Agent 改过时暂停保存并提示冲突，
  由用户选择「覆盖磁盘」或「重新加载」。写盘是「临时文件 + rename」的原子替换，
  中途失败/磁盘满不会留下半截文件
- 每个文件可「撤销」到基线（两步确认）：已跟踪文件回到基线版本，**新增的文件会被删除**；非 git 工作区不支持
- 卡片头部可切换对比基线：**本轮 / 上一轮 / 上 N 轮**（保留最近 10 轮），选定后统计、diff、撤销都按那一轮算

基线用 `git stash create` 记录（干净时回退 `HEAD`），每轮只存一个 hash，不存 diff。

## 数据布局

数据根由调用方注入（CLI 用 `--data-dir`，桌面用 `app.getPath("userData")`）：

```
<root>/
├─ session.sqlite    对话与文档（WAL 单文件库）
├─ workspace/        模型可读写的工作区（工具默认 cwd）
├─ subapps/          子应用安装记录、安装包、任务与审计数据
├─ tools/            自举工具安装目录
└─ logs/             结构化日志
```

子应用源码通常位于 `<root>/workspace/subapps/`；仓库里的 `subapps/` 是示例，不会自动覆盖工作区中的应用。安装记录和不可变安装包分别位于 `<root>/subapps/installations/` 与 `packages/`。

`subapps/task-board/` 展示了 UI 调用 Service 并使用托管 records 保存数据：在 manifest 中声明方法、输入输出 Schema 和所需能力，UI 使用 `piSubapp.service.call` 调用，Service 使用 `piSubapp.service.handle` 注册。每次调用使用独立 Service 环境，跨调用状态应保存在获授权的存储中。调用可用 `timeoutMs` 或 `AbortSignal` 取消；失败时可读取错误的 `code`。

Service 获得 `ai.run` 授权后可以调用独立 AI 会话；非 `analysis` profile 可在获得 `workspace.read` 授权时使用 `read_workspace`，`coding-networked` 和 `automation` 可在获得 `network.fetch` 的 host 与 GET 授权时使用 `fetch_network`。工具输出最多 64 KiB，网络不自动跟随重定向；经 UI–Service RPC 调用时，方法还须声明相关能力。读取的内容会进入会话和模型上下文，会话历史不会随撤权自动删除。

在 macOS 上，`coding-workspace`、`coding-git`、`coding-networked` 和 `automation` 可在 `workspace.write` 授权范围内请求创建最多 4 KiB 的新文本文件；同时获得读写授权时，可比较完整旧内容后请求替换现有普通文本文件。`coding-git`、`coding-networked` 和 `automation` 可在 `command.run` 授权下请求读取 Git 已跟踪文件状态，或同时获得 `workspace.read` 后请求执行有限的只读系统工具。操作需工作区 scope、对应命令 scope 和逐次确认；不支持任意程序或 shell。替换仅支持受限文件，中断可能留下临时文件，且不保证防止同一系统用户并发更换路径。这些代理、沙箱及确认流程尚未行为验证；具体 scope 和限制见 [对话式构建指南](docs/Subapp-对话式构建指南.md)。

通过 SDK 发起除 GET、HEAD 以外的网络请求时，除现有 host/method 授权外，还需要在主窗口逐次确认；地址可能包含敏感参数，确认结果会审计但不会记录地址。取消、超时、撤权或无法写入确认审计时请求会被拒绝，后台任务也需要确认。GET 仍可能产生服务端副作用，应用必须自行控制。此确认流程尚未进行行为验证。

可检查 `supports("ai.run.outputSchema")` 后向 `ai.run` 的第四个参数传入 `outputSchema`，要求模型仅返回 JSON，宿主按支持的 Schema 子集校验后返回 `output` 字符串；业务规则仍由 Service 校验。即使结果校验失败，已经产生的模型用量仍会计入。新工具代理及输出校验尚未进行行为验证。

主对话可用 `create_subapp_template` 创建 Web、React 或 Vue 源码；有任务管理和后台统计需求时，可选择 Web 任务清单起点，它声明 records 和任务权限。单集合记录管理也可使用 `create_declarative_subapp` 按字段声明生成 Web 页面、CRUD Service 和数据模型，复杂业务仍需修改源码。`inspect_subapp` 提供隔离构建和静态诊断；`diagnose_subapp` 可在临时环境检查页面交互、经临时调度器执行 Job 和事务事件及少量 Service 方法，用例可引用前序结果或断言有限的错误码，并可选择独立空存储、网络或 AI 模拟响应，不能验证生产任务队列、真实数据、模型或外部服务。UI 构建固定使用宿主的 esbuild 0.28.2、React 19.3.1 或 Vue 3.5.30，Vue 当前使用 JS/TS 渲染函数。声明式生成、任务清单起点、页面诊断、构建沙箱的收紧及运行诊断的隔离和行为尚未手动验证；详细限制见 [对话式构建指南](docs/Subapp-对话式构建指南.md)。

隐藏子应用界面不会取消正在执行的调用；界面刷新或渲染进程崩溃会取消旧页面的调用。崩溃后重新打开时，宿主会尝试单独恢复界面，成功时不影响后台 Service 和任务；恢复失败可能重建 Runtime 并中断在途工作。停用、撤权和卸载会等待正在进行的界面恢复结束。取消不会撤回已经发生的副作用。

任务清单示例支持为任务添加最多 5 个标签，并按标签筛选、每页显示 10 条。Service 原子维护任务与标签关系；支持事务事件的宿主在新增、编辑和删除时同时登记统计任务，条件冲突不会产生事件，旧宿主仅保存数据。编辑和删除需要 `storage.records` 和 `jobs.manage` 授权；事件队列满时变更也会失败。界面会跟踪最新统计任务，包括尚未投递的短暂等待，并可手动刷新状态；超过两分钟仍未找到任务时停止自动等待。筛选按标签精确匹配，结果按记录键分页。示例的 v3 模型还要求标签记录引用存在的任务键；本轮新增行为尚未验收。

示例使用 `formatVersion: 3`：界面可以读取获授权的存储，但 KV、records 和 Blob 写入或删除只能由 Service 发起；后台任务和 Service 方法仍按各自授权执行。v3 在 v2 的写入边界上增加模型和事件声明；旧 Host 会拒绝不认识的格式。旧的 `formatVersion: 1` 保留界面写入行为，从 v2 或 v3 升级为 v1 必须重新确认。

v3 应用可声明 `recordModels`、`storageSchemaVersion` 和 `storage.records`：每个模型包含集合名、受支持的 JSON Schema、可选的记录键字段 `keyField`、标量字段 `indexes` 和引用 `references`（引用字段指向目标集合的记录键）。Host 启动前检查已有数据，在单次写入或整批 records 事务提交前检查模型和引用；未声明的集合不受模型约束。删除被引用的记录需要在同一批中删除引用。索引字段限小写字母、数字和下划线，查询支持使用对应的标量条件。

模型变更需提高 `storageSchemaVersion`，并在 `storageMigrations` 中声明从旧版本到新版本连续的单版本步骤。每步的 `operations` 可为空，也可使用记录操作 `{ type: "renameField", collection, from, to }`、`{ type: "removeField", collection, field }`、`{ type: "setDefault", collection, field, value }`，或者 KV 操作 `{ type: "renameKvKey", from, to }`、`{ type: "removeKvKey", key }`、`{ type: "setKvDefault", key, value }`。KV 操作的可选 `scope` 为 `installation`、`workspace` 或 `conversation`，缺省为 `installation`；后两者分别作用于该安装实例中已有 KV、records 或 Blob 的各个对应 scope，不创建未来的 scope。每个 scope 独立检查目标键和配额，任一冲突会使整个迁移失败；单次迁移最多涉及 10,000 个非 installation scope，记录及 KV scope 操作合计最多处理 100,000 项，KV 默认值新增内容最多 16 MiB。旧版有歧义的 conversation 命名空间拒绝自动迁移。默认值仅写入缺失的键，且仅支持 JSON 标量。迁移需要用户审核升级，并按所涉及的数据授予 `storage.records` 和/或 `storage.kv`；声明记录模型也需要授予 `storage.records`。Host 停止应用及任务后快照并校验 SQLite 和 Blob，在一个 SQLite 事务中执行记录与 KV 迁移，并检查目标模型；新代码启动前失败或进程中断时尝试恢复快照、旧包及授权。新代码可能执行后不会自动恢复旧快照，需要检查数据并明确重试当前版本。迁移状态和结果保存在安装实例目录；该流程针对进程中断，不保证系统断电时的磁盘写入持久性。当前应用 SDK 仍仅访问 installation 存储。缺失迁移步骤会拒绝升级，不认识新增操作或 scope 字段的旧 Host 会拒绝安装；跨 scope 迁移尚未进行行为验证。

可选的 `{ type: "renameBlobJsonField", collection, blobField, from, to }`、`{ type: "removeBlobJsonField", collection, blobField, field }` 和 `{ type: "setBlobJsonDefault", collection, blobField, field, value }` 在升级时处理记录顶层字段引用的同 scope JSON Blob。记录没有引用字段时跳过；引用无效、Blob 不存在、跨 scope、字段冲突、内容不是 UTF-8 JSON 对象或超限时失败。每次操作对重复引用的 Blob 只处理一次；字段缺失的重命名和删除、已有字段的默认值不会改写文件。需要 `storage.records` 和 `storage.blobs` 授权。单个 JSON Blob 限 64 KiB，累计读取及写入限 16 MiB，并检查每个 scope 的 Blob 配额。文件在同目录临时写入后替换，SQLite 元数据随后更新；无法提供安全的禁止符号链接和非阻塞打开标志时拒绝迁移。文件和数据库不是同一文件系统事务，依靠升级快照处理新代码运行前的失败及中断，不保证断电持久性。此功能不支持任意二进制变换或应用迁移脚本；本轮尚未做行为和中断恢复验证。

二进制 Blob 可声明 `{ type: "spliceBlobBytes", collection, blobField, offset, expectedBase64, replacementBase64 }`，对该记录字段引用的同 scope Blob，在指定字节偏移处校验并替换字节。例如 `offset: 0, expectedBase64: "T0xE", replacementBase64: "TkVX"` 将开头的 `OLD` 替换为 `NEW`。原字节必须非空，替换字节可以为空；两者均为标准 Base64，解码后各限 4 KiB。偏移越界或任一引用的原字节不匹配时整个升级失败；每次操作对重复引用只处理一次。单个二进制 Blob 及结果限 10 MiB，读取和写入与 JSON Blob 迁移共享 16 MiB 总上限和 scope 配额。此操作需要 `storage.records`、`storage.blobs`，由升级审核展示；旧 Host 会拒绝未知迁移操作。文件与 SQLite 的恢复边界同上，按用户要求尚未进行行为或中断恢复验证；它不执行任意转换脚本。

本地 UI 获得 `jobs.manage` 授权后，可以使用 `piSubapp.jobs.enqueue(input)`、`get(jobId)` 和 `cancel(jobId)` 提交、查看和取消本安装实例由应用提交的后台任务；宿主提交的任务不能通过应用 SDK 查询或取消，需由宿主管理。通过 `supports("jobs.manage")` 检查宿主支持。Service 用 `jobs.handle` 注册处理函数，输入限 64 KiB 的 JSON 对象。任务仅在桌面宿主运行时执行，重启恢复采用至少一次语义，处理函数须使用稳定的 Job ID 或其他方式保证副作用幂等。撤销 `jobs.manage` 后，已排队的应用任务不会派发，运行中的任务会取消；宿主手动提交的任务不受该能力控制。Service 不能调用任务管理接口。

一次性定时任务可用 `supports("jobs.schedule")` 检查，并通过 `piSubapp.jobs.schedule(input, scheduledAt)` 提交：时间为未来一年内的 Unix 毫秒，返回的 Job ID 可用于查询和取消。任务在到期且宿主及应用运行、授权有效时进入执行；宿主关闭或应用停用期间不会运行，恢复后已到期的任务会补跑。时间受系统时钟、宿主负载和队列限制影响，不保证精确触发；任务恢复与重试仍是至少一次语义，业务副作用需要幂等。定时任务与普通任务共享队列配额。任务清单示例可以设置延后统计秒数。

`supports("jobs.scheduleRecurring")` 表示支持 `piSubapp.jobs.scheduleRecurring(input, scheduledAt, repeatEveryMs)`。首次时间为未来一年内的 Unix 毫秒，间隔为 1 分钟至 30 天的整数毫秒；同一周期任务始终使用同一个 Job ID，成功后安排下一周期，重试耗尽、超时或取消后停止。宿主恢复后最多补跑一个已到期周期，其他错过的周期会跳过；运行时间超过间隔也会跳过已经错过的周期。状态中 `scheduledAt` 是下一次计划时间，`repeatEveryMs` 为周期，`lastSucceededAt` 是最近一次成功完成时间。Service 的 `job.occurrenceId` 在同一周期的重试或恢复中保持不变，在不同周期变化；它只能帮助业务去重，不保证外部副作用恰好执行一次。周期任务使用现有队列及资源配额；每轮结束并等待在途 Broker 请求结算后释放该周期用量，installation 用量按 UTC 日累计并保留在宿主账本，超限可导致后续周期失败。

v3 应用可在 `jobEvents` 中声明事件名和 `inputSchema`。获 `jobs.manage` 授权的本地 UI 使用 `jobs.emitEvent(name, data, eventId)` 发布，生成的任务输入为 `{ event: { name, eventId, data } }`，由 Service 的 `jobs.handle` 处理。相同安装实例、事件名和 ID 在任务记录保留期间去重；相同 ID 配不同数据会被拒绝。事件 ID 须为 1–128 字节且不含敏感信息。返回成功前宿主已持久化任务，恢复与执行仍是至少一次；记录删除后去重失效。此接口与存储写入不是同一事务；需要原子登记时使用下述 `transactionAndEmit`。宿主关闭或应用停用期间不接收事件，也不提供外部事件订阅。

`supports("jobs.idempotency")` 表示应用可在 `jobs.enqueue(input, { idempotencyKey })`、`jobs.schedule(input, scheduledAt, { idempotencyKey })` 或 `jobs.scheduleRecurring(input, scheduledAt, repeatEveryMs, { idempotencyKey })` 中提供 1–128 字节的字符串键。同一安装实例内，同一键和相同请求返回原 Job ID，参数不同则拒绝；不同安装实例互不影响。调用方须在重试时保留原键和全部参数；不要将密钥或其他敏感信息作为幂等键。任务记录删除后键即失效，之后可以创建新任务。此机制只去重提交，不阻止任务在恢复或重试时重复执行。

本地 UI 获得 `jobs.manage` 授权后，可使用 `supports("jobs.list")` 检查并通过 `piSubapp.jobs.list()` 查找本安装实例由应用提交的任务，重开页面后可继续查看和取消。最多返回 50 条，排队及运行中任务优先，其余按更新时间倒序；不返回任务输入或宿主提交的任务。任务清单示例在后台任务变化时显示状态，兼容缺少列表接口的旧宿主。

每个安装实例最多保留 1000 条应用提交的任务记录；达到上限后需清理已结束的记录才能继续提交。支持 `jobs.delete` 的宿主允许本地 UI 使用 `piSubapp.jobs.delete(jobId)` 删除本实例已完成、失败或取消的应用任务记录；运行中或排队的任务须先结束。用户也可在应用工坊按安装实例清理已结束的应用任务，每次最多 500 条。该限制不包含宿主提交的任务，也不是磁盘总量限制。任务清单示例提供删除记录按钮，并兼容不支持该接口的旧宿主。

获授权的应用可通过 `supports("storage.kv.delete")` 检查并使用 `piSubapp.storage.delete(key)` 删除本安装实例的 KV 数据；删除已有键返回 `true`，键不存在返回 `false`，删除后释放相应的逻辑配额。v2 应用只有 Service 可删除，v1 应用的 UI 保留写入权限。删除不保证从数据库文件或备份中物理擦除。

每个安装实例最多并发 64 个 SDK 请求，其中 Network Broker 最多并发 8 个；超限请求会立即失败。UI、Service 和后台任务共享持久化的 installation 账本，每个 UTC 日限制网络响应内容 20 MiB、Blob 写入 50 MiB、AI 报告用量 200,000 tokens；Job 另有单次任务或周期的持久用量限制，同一周期的重试和重启恢复累计用量。宿主启动时清理已结束任务及旧周期残留的任务用量，保留待执行任务当前周期的累计用量；此恢复清理尚未行为验证。网络响应按接收块记账，超限会停止读取，但已经接收的数据和外部副作用无法撤回；Blob 写入前计入请求量，失败也不退款。AI 可能在运行结束后才得知实际用量，失败或取消的消耗可能无法统计。账本保存在 `subapps/resource-usage.sqlite`，卸载时删除该实例的记录；installation 配额跨 UTC 日重置，系统时钟回拨时沿用已记录日期。账本不是物理磁盘、带宽或 AI 费用硬配额，账本故障或突然断电时已发生的外部消耗可能未计入；工坊审计中可查看当日用量和部分配额拒绝原因。

托管 records 默认每个安装实例最多 1,000 条、JSON 值合计 10 MiB，超限写入会被拒绝；该限制不包括键名和数据库文件开销。已有数据超过新限制时仍可读取，仅允许逐步缩小记录的写入。

可通过 `supports("storage.records.query")` 检查查询支持，并使用 `piSubapp.storage.records.query(collection, { limit, after, filters })` 分页读取。`limit` 默认为 50，范围为 1–100；`filters` 最多 8 条，格式为 `{ field, equals }`，按顶层字段的字符串、数字、布尔值或 null 等值匹配，多个条件同时成立。返回的 `nextCursor` 可作为下一页的 `after`，按记录键升序读取；分页不是快照，期间数据变化可能影响后续结果。v3 声明的索引可用于对应字段的查询，其他过滤可能扫描集合；原有 `list` 行为不变。

支持 `storage.records.query.numeric-range` 的宿主还可使用 `{ field, gt }`、`{ field, gte }`、`{ field, lt }` 或 `{ field, lte }` 按顶层数字字段过滤。每条条件仅能指定一个运算符，组合多个条件可表达区间；非数字字段不会匹配，结果仍按记录键分页。

可通过 `supports("storage.records.batch")` 检查原子批量写入支持；`piSubapp.storage.records.batch(operations)` 接受 1–100 个 `{ type: "put", collection, key, value }` 或 `{ type: "delete", collection, key }` 操作，整个请求限 64 KiB JSON。操作依次执行并检查配额，失败时回滚整批；若回滚本身失败，Broker 会停止并提示提交状态需要检查。删除不存在的记录是无操作。只支持当前安装实例的 records，不包含读取、KV、Blob 或外部副作用。v2 应用仅 Service 可调用，v1 应用的 UI 保留写入权限。

可通过 `supports("storage.records.get")` 检查按键读取支持；`piSubapp.storage.records.get(collection, key)` 返回 `{ key, value }`，不存在时返回 `undefined`，因此可以区分存储的 `null`。`supports("storage.records.conditionalBatch")` 表示支持 `conditionalBatch(conditions, operations)`：每个条件可要求记录不存在，或要求记录存在且 JSON 值与给定值相同；对象属性顺序不影响比较，数组顺序影响比较。所有条件在同一批写入事务中先检查，成功返回 `{ ok: true }`；首个条件不满足时返回 `{ ok: false, conflictIndex }`（从 0 开始），不执行任何写入。条件和操作各至少一项、合计最多 100 项，整个请求限 64 KiB JSON；配额失败也会回滚。适用原有 records 授权及 v2/v3 UI 写入限制。这是按值比较，不包含版本号，无法检测值先改变后恢复的情况。

`supports("storage.records.transaction")` 表示支持 `transaction(actions, conditions = [])`：在同一 records 事务中依次执行 `get`、`query`、`put` 和 `delete`，读取能看到该事务此前的写入，返回结果与操作顺序对应；条件冲突不执行操作。条件和操作合计最多 100 项，请求限 64 KiB，读取结果各项 JSON 合计限 1 MiB。失败会回滚整批，v2/v3 仅允许 Service 调用。操作须预先声明，不能在事务中运行应用回调，也不包含 KV、Blob 或外部副作用。

`supports("storage.records.transactionAndEmit")` 表示 Service 可调用 `transactionAndEmit(actions, { name, eventId, data }, conditions = [])`，在同一 SQLite 事务提交 records 和一个已声明事件。需要 `storage.records` 与 `jobs.manage` 授权；由 UI 调用的 Service 方法也必须在 `requiredCapabilities` 声明这两项。条件冲突不登记事件，成功返回事务结果及稳定的 `jobId`，不表示任务已进入调度器或已执行，投递前查询该 ID 可能提示任务不存在。宿主将待投递事件转交现有调度器，停用、撤权、队列已满或事件声明不兼容时保留待投递记录，恢复可执行条件后重试；改变事件 schema 前应保持对已有事件的兼容。相同事件名和 ID 搭配完全相同的事务请求会返回原结果，不同请求会被拒绝；比较包含 JSON 属性顺序。此去重与 `jobs.emitEvent` 分开计算。已投递的去重记录至少保留七天，之后可能在新事务中清理；任务记录删除不立即清除去重记录。每实例最多保留 128 条待投递事件、1,000 条事件记录及 4 MiB 事件数据和结果，超限时事务整体失败。任务恢复和执行仍是至少一次，外部副作用需要应用自行幂等；文件系统断电持久性及本轮新增行为尚未验证。

`supports("storage.transaction")` 表示 Service 可使用 `piSubapp.storage.transaction(actions, conditions = [])` 在一个 SQLite 事务中顺序操作本安装实例的 records 和 KV。除上述 records 操作外，actions 可包含 `{ type: "kv.get", key }`、`{ type: "kv.set", key, value }` 和 `{ type: "kv.delete", key }`；KV 读取结果为 `{ kv: { exists: false } }` 或 `{ kv: { exists: true, value } }`，可以区分缺失和 `null`。条件除原 records 条件外，还可使用 `{ type: "kv", key, exists: false }` 或 `{ type: "kv", key, exists: true, value }`。事务开始时检查条件，依次执行操作并检查 KV、records 配额及记录模型，冲突不写入，其他失败回滚。事务数量、请求大小和读取结果上限与 records 事务相同；按值比较无法检测值改变后恢复。Service 必须同时获得 `storage.kv` 和 `storage.records` 授权，UI 调用的 Service 方法也必须声明这两项。

例如，在 Service 中原子保存任务和最近任务 ID：

```js
if (!window.piSubapp.supports("storage.transaction")) throw new Error("请升级宿主。")
const result = await window.piSubapp.storage.transaction([
  { type: "put", collection: "tasks", key: task.id, value: task },
  { type: "kv.set", key: "last_task_id", value: task.id },
], [{ collection: "tasks", key: task.id, exists: false }])
if (!result.ok) throw new Error("任务编号已存在。")
```

`supports("storage.transactionAndEmit")` 表示 Service 可使用 `piSubapp.storage.transactionAndEmit(actions, event, conditions)` 同时提交 KV、records 和一个声明式事件；除以上存储授权外，还需 `jobs.manage`。事件队列、去重和投递语义与 records 事务事件相同。上述声明式事务不包含 Blob、应用回调或外部副作用；本轮新增能力尚未进行行为和恢复验证。

`supports("storage.transaction.callback")` 表示 Service 可调用 `piSubapp.storage.runTransaction(async tx => ...)`，按业务读取结果决定写入。`tx.kv` 提供 `get`、`set`、`delete`，`tx.records` 提供 `get`、`put`、`delete`；读取须等待，写入先暂存，后续读取可看到已暂存的值。回调正常结束后，Host 检查 installation 的 KV 和 records 版本，并在同一 SQLite 事务中提交写入。期间其他写入即使恢复原值也会造成冲突，其他 scope 的写入也可能造成冲突。成功返回 `{ ok: true, value }`；冲突返回 `{ ok: false, reason: "conflict" }`，不自动重试。回调抛错或结束时还有未完成的读取，则不提交。

```js
const result = await window.piSubapp.storage.runTransaction(async tx => {
  const record = await tx.records.get("tasks", taskId)
  if (!record) throw new Error("任务不存在。")
  tx.records.put("tasks", taskId, { ...record.value, done: true })
  tx.kv.set("last_done", taskId)
  return taskId
})
if (!result.ok) throw new Error("数据已变化，请重新操作。")
```

`supports("storage.transaction.callback.query")` 表示回调内还可调用 `await tx.records.query(collection, options)`，支持与普通 records 查询相同的过滤和分页，并能看到调用前暂存的写入。Host 在短事务内重放这些写入并查询，随后回滚预览；期间检测到版本冲突时事务返回 conflict。查询结果上限为 1 MiB，暂存写入和查询参数合计限 64 KiB；每次查询都会重放此前写入并检查配额，可能比按键读取更昂贵。

`supports("storage.transaction.callback.emit")` 表示 Service 可调用 `runTransactionAndEmit`，从回调返回已声明的事件，将暂存的 KV、records 写入和事件原子提交。成功只返回 `{ ok: true, jobId }`，冲突返回 `{ ok: false, reason: "conflict" }`；回调须返回 `{ name, eventId, data }`。例如：

```js
const result = await window.piSubapp.storage.runTransactionAndEmit(async tx => {
  const record = await tx.records.get("tasks", taskId)
  if (!record) throw new Error("任务不存在。")
  tx.records.put("tasks", taskId, { ...record.value, done: true })
  return { name: "task_updated", eventId: requestId, data: { taskId } }
})
if (!result.ok) throw new Error("数据已变化，请重新操作。")
```

回调事务需要 `storage.kv` 和 `storage.records` 授权；登记事件还需 `jobs.manage` 和兼容的 `jobEvents` 声明，由 UI 调用的 Service 方法须声明这些权限。事件和暂存写入必须一起通过 64 KiB 请求限制，事件的队列、去重和投递语义与 `transactionAndEmit` 相同；相同事件 ID 只有在暂存写入及事件完全相同时才能返回原 `jobId`，已提交事件的重复请求先检查去重，再检查存储版本。业务应使用稳定的请求 ID，且不能假定重复运行的回调会生成相同写入。回调最多 100 次读取或写入；除短暂的查询预览外，回调执行期间不持有数据库锁，模型在提交时检查。事务不包含 Blob 或回调中的外部副作用；不要在回调内执行不可撤销的操作。冲突、权限、事件投递、恢复和 Electron 回调行为尚未在本轮验证。

Service 方法目前支持有限的 JSON Schema 子集：对象、数组、字符串、数字、整数、布尔值、null、基础范围与标量枚举；引用、正则和组合 Schema 尚不支持。同一安装实例一次只执行一个 UI–Service 调用，单次输入和输出分别不超过 64 KiB。

后台 Job 的 handler 可用 `job.id` 作为幂等键，并通过 `job.isCancelled()`、`job.onCancel()` 响应取消。中断后的 Job 可能使用同一 ID 再次执行；应用需要自行保证副作用幂等，取消不会撤回已经发生的副作用。

Job 状态以任务文件为准。Job 和 SDK 的审计日志写入失败时不会改变已完成操作的结果，宿主会记录错误；该情况下审计日志可能缺少事件。

约定：**存储失败不降级**到内存库——失败必须显式可见，否则「数据没写入库」会被误当成「功能正常」。
一个库文件只允许一个 Harness（单写者），这里不做跨进程锁。

## 架构

```
renderer ──▶ shared-types                     （只读副本 + IPC，不碰存储）
preload  ──▶ shared-types
main     ──▶ core ──▶ shared-docs / shared-types ──▶ extensions/*
core     ──▶ pi-durable / pi-ai / chord       （禁止 import electron）
cli      ──▶ core / shared-types
```

边界由 ESLint `no-restricted-imports` 机器强制，不靠人记：

| 范围 | 禁止 import | 原因 |
|---|---|---|
| `apps/desktop/src/renderer/**` | `electron`、`node:*`、`pi-durable`、`@pi/core`、`@pi/shared-docs` | 渲染进程不得持有 Harness，一律走 `window.pi` |
| `packages/**`、`apps/cli/**` | `electron` | core / 扩展 / CLI 必须能被纯 Node 脚本验收 |

桌面端以 `apps/desktop/src/main/` 管理宿主与子应用运行时，`src/preload/` 暴露受限桥接，`src/renderer/src/` 负责界面；会话副本、会话导航和子应用界面状态分别由对应 hook 管理。

### 契约在哪里

| 契约 | 位置 |
|---|---|
| 帧协议、副本结构、内置 kind 常量 | `packages/shared-types/src/frame.ts` |
| 命令通道（`invoke` ↔ `handle`） | `packages/shared-types/src/ipc.ts` |
| 推送通道（`send` ↔ `on`） | `packages/shared-types/src/push.ts` |
| 业务视图模型（会话摘要 / 工具展示 / 宿主状态） | `packages/shared-types/src/domain.ts` |
| 错误码与封套 | `packages/shared-types/src/errors.ts` |
| `app.*` 文档与条目定义 | `packages/shared-docs/src/*` |

**kind 一旦写入库就是契约**：`pi.user` / `pi.assistant` / `app.settings` 这类字符串改名等于让旧数据读不出来。
修改这些值必须核对已保存数据的兼容性，并提供迁移或明确接受旧数据不可读；不新增测试文件。

### 三层运行时

1. **storage → open → root/补配置 → resume**：恢复任务前先准备模型，启动顺序可日志化（`PI_LOG_LEVEL=debug`）。
2. **SessionManager**：会话操作（submit / abort / fork / reset / compact / inbox / view），只返回数据、不打印，CLI 与桌面 IPC 共用。
3. **FrameHub**：把「会话视图变了」变成 `(convId, seq, ops)`，`open()` 不补发历史，每会话 seq 单调 +1。

## 配置

CLI 与未打包桌面会加载根目录 `.env`（不入库），已导出的环境变量优先。

桌面还可以在右上角「模型」里填模型 id、网关地址和 API Key：
环境变量优先（此时面板锁定）；没有环境变量时用应用内配置，密钥用 Electron safeStorage 加密存到
`<数据根>/model-key.bin`（0600），不写 SQLite、不回显。保存后**只影响新会话**，已有会话保持原模型；
缺模型的旧会话（含根会话）会补一次默认模型，不覆盖已有选择。系统密钥链不可用时明确报错，不会退回明文。

`.env` 里的变量：

| 变量 | 必需 | 说明 |
|---|---|---|
| `ANTHROPIC_API_KEY` | 是 | 网关 API key，每次请求时解析 |
| `ANTHROPIC_BASE_URL` | 否 | 默认 `https://api.anthropic.com` |
| `ANTHROPIC_MODEL` | 是 | 网关支持的模型 id。不猜模型；缺配置或模型不可用时不能生成回答 |
| `PI_MODEL_CATALOG` | 否 | 设置为 `tokenplan` 时启用 TokenPlan 模型目录及其请求头；须自行将网关地址和凭证配置为兼容服务 |
| `PI_LOG_LEVEL` | 否 | `debug` 时把启动链路打到 stderr |
| `PI_FAIL_STORAGE_COUNT` | 否 | 开发验收用：前 n 次提交输入时故意落库失败，以验证失效与重启恢复；注入后写标记，重启不再注入 |
| `PI_CRASH_POINT` | 否 | 开发故障注入：`after-submit` / `during-tool` / `after-tool-result` / `mid-generation` / `between-phases`；命中真实运行阶段后强杀进程，恢复前必须清除该变量 |
| `PI_DEV_SERVER_URL` | 否 | 由 `pnpm dev` 注入 |

模型网关走 Anthropic Messages 协议，并自带两个请求头（`user-agent: claude-cli/…`、`x-app: cli`）——
非 Claude Code 的客户端会被网关 403。

## 开发

```bash
pnpm typecheck && pnpm lint && pnpm smoke && pnpm build   # 提交前例行
```

改动前请读 [AGENT.md](./AGENT.md)（名字是契约、先提交后展示、主进程唯一写者、错误按范围分级）。
桌面构建入口位于 `apps/desktop/build/`，已有子应用验证脚本位于 `apps/desktop/checks/`；运行命令仍见根目录 `package.json`。
CI 在 `.github/workflows/ci.yml`：`verify` 跑类型检查、lint、CLI 冒烟和已有子应用检查，`desktop` 验证构建产物。
项目不维护 `.test.*`、`.spec.*` 或专用测试 fixture，不为功能自动补测试文件或测试 npm/CI 任务；
涉及存储恢复、工具副作用和安全边界时，另做必要的手动验证，未验证能力明确标注。

core 的分层与边界见 [`packages/core/README.md`](./packages/core/README.md)；
终端入口的参数、REPL 命令与退出码见 [`apps/cli/README.md`](./apps/cli/README.md)。

## 故障排查

**模型调用 403 / 401**：网关只认 Claude Code 的客户端标识。先用 `curl` 带上同样的头验证，
再怀疑代码；`baseUrl` 要不要带 `/v1` 用 `curl` 定，不要猜。

**`pnpm install` 后 Electron 二进制缺失**（`apps/desktop/node_modules/electron/dist` 不存在）：
本机无法直连 GitHub releases，`.npmrc` 已切到 npmmirror。

```bash
cd apps/desktop/node_modules/electron && node install.js
```

**`--memory` 与 `--data-dir` 同时传**：互斥，参数解析会直接报错——前者不写文件、后者要写文件。

**桌面窗口白屏**：主进程 `did-finish-load` / `did-fail-load` 会打日志；`PI_DEV_SERVER_URL` 未注入时
加载的是 `dist/renderer/index.html`，需要先 `pnpm build`。

**存储失败**：桌面进入不可用状态，停止发送、审批和会话操作，保留已加载历史副本，并提供「重启应用」入口。
CLI 会主动结束等待并以失败码退出。重启是重新打开存储，不是重试单次写入或降级到内存库；
如果工具结果未知，应先检查工作区副作用再决定是否执行新操作。

## 已知限制

- 打包后的应用不自动寻找开发仓库 `.env`，需显式注入环境配置；安装包的配置入口与运行行为尚未验收。
- 已有会话的非空模型配置不被环境变量或桌面设置覆盖；旧版留下的非 root 空模型会话尚不自动迁移，可使用新建会话。
- 会话列表的忙碌/排队状态不会随任务结束自动刷新。
- 侧栏标题要花一次模型调用（只有第一条用户消息超过 10 字时）：没配模型或调用失败时退回截断的原文，不会重试。
- 时间节点是这份功能上线后自己记的（`app.activity`）：`pi-durable` 不存墙钟时间，所以更早的旧会话没有时间、
  排在「最近」末尾，等它再次提交输入后才有。
- 「删除会话」是物理删除、不可恢复：`pi-durable` 没有删除接口，这里自己开一条 SQLite 连接在事务里级联删掉
  条目 / 任务 / 提交 / 文档（`packages/core/src/storage/purge.ts`）。正在运行、还有子会话的会话不可删除；
  `--memory` 与测试用的内存库没有 SQL 后端，退回「从列表移除」。
- 根会话（SDK 的 reserved id `1`）也可以删：删除会连 `record_ids` 登记行一起清掉，下次启动 `harness.root()`
  用同一个 id 重新建一个空根会话。界面不依赖它必须存在（起始会话优先选它，不存在就退到「最近」第一条），
  新建会话的默认模型开机时就记住了，不依赖根会话的 agent 文档还在。
- 失效恢复只支持应用重启，不做进程内热重建；重启不能自动修复磁盘满、损坏的数据库等底层问题。
- 强杀恢复在本地模型与真实 SQLite 下验证，真实远程模型及安装包仍需单独验收；未完成模型请求可能重发，不能保证远端调用恰好一次。
- 桌面主进程把 `@earendil-works/*` 留在打包产物外面（esbuild 内联会破坏它们的 ESM 循环引用，
  实测 `InMemoryCredentialStore is not a constructor`），所以 `electron-builder.yml` 必须把生产
  `node_modules` 一起打进 asar；否则应用只能在仓库里跑，拷贝后就找不到依赖。
- `bash` 不是完整读取白名单：只额外屏蔽常见凭证目录和 dotenv，其他位置的敏感文件仍可能被读取并通过工具输出交给模型。
  禁止命令联网不等于杜绝信息外传。临时目录（包括较宽的 `/private/var/folders` 例外）仍可写，
  但本应用 `pi-sandbox-*` 策略目录不可被命令改写；工作区内破坏仍需审批、版本控制和备份。
- SubApp 新包使用带文件边界的内容摘要。旧版已签名包因摘要不能唯一绑定文件布局而拒绝启动；需重新构建并安装新版本，应用数据不会自动删除。开发环境仍可读取未签名的旧包。
- SubApp 构建只支持 macOS Seatbelt：源码快照和编译分别限制可读路径、网络、子进程和写入目录，白名单路径及其祖先目录的元数据仍可被读取；不支持的系统会拒绝构建。构建桌面应用需要 macOS 命令行开发工具，以编译随应用分发的源码快照程序；快照程序缺失时 SubApp 构建会失败关闭。源码链接和并发变更会被拒绝，但同一系统用户对文件的并发操作不能视为已完全隔离。
- 外部页面必须获 `external.embed` 授权；普通 origin 和登录重定向 scope 须分别匹配 manifest 的 `embedOrigins` 和 `embedRedirectOrigins`。旧包若将两类 scope 写反或重复声明，将无法验证或启动，需要修正声明并重新构建安装。
- 内联编辑的手动保存阈值是 **512KB**：再大就只能 `⌘S`，此时没有自动保存兜底，忘记按会丢改动；
  应用内编辑上限 2MB，超过请用系统程序打开。
- 撤销只保留最近 **10 轮**基线；更早的轮次已被丢弃，不能回滚到那时；非 git 工作区不可用。
- 文件工具仍是应用层检查，真实路径解析失败、断链或取消时拒绝操作，但检查与实际 I/O 之间仍有竞态窗口。
  进程收尾沿用 SDK 的进程组管理，不保证终止主动脱离进程组的程序；运行不可信插件需更强的隔离机制。
- 沙箱用的是 Apple 的 **deprecated API** `sandbox-exec`（macOS 26.2 实测可用）：将来被移除后需要走容器/VM 路线
  （`docs/沙箱方案.md` §3）。进程内文件工具（`write`/`edit`）走的是应用层路径边界，不在内核沙箱里
  （理由与 Phase 2 的 tools worker 计划见同一文档）。
- 打包状态：`pnpm package:dir` 约 2 分钟产出 `.app`（`npmRebuild: false`，只出应用不做 DMG）。
  已在产物内验证：`node:sqlite`、safeStorage 加密密钥、Seatbelt 沙箱、无 `.env` 的首次配置与真实对话、
  清除密钥后继续生成。DMG 仍受网络限制（下载 dmgbuild 超时），发布时再出。
- V1 不做：多窗口写同一会话、云端同步、多进程打开同一 SQLite、插件市场、移动端。
