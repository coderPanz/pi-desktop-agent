# 对话式构建 Subapp 指南

主对话可使用 `create_subapp_template` 创建源码，用 `inspect_subapp` 获取构建与静态诊断，再使用 `prepare_subapp_install` 创建待用户确认的安装候选。

## 源码位置

所有待构建的源码必须放在：

```text
<workspace>/subapps/<package-id>/
```

最小文件布局：

```text
subapps/hello-subapp/
├── manifest.json
├── ui/
│   └── index.html
└── service/           # 可选；声明工具时必需
    └── index.ts
```

创建新应用时可调用 `create_subapp_template({ packageId: "hello-subapp", name: "Hello Subapp", framework: "web" })`，`framework` 也可为 `react` 或 `vue`。工具只创建新目录，不覆盖现有源码；默认 `basic` 模板包含一个无额外权限的 `greet` Service 方法。

需要任务清单、托管记录和后台统计时，可调用 `create_subapp_template({ packageId: "my-tasks", name: "我的任务", framework: "web", starter: "task-board" })`。此起点复用随桌面应用打包的任务清单示例，包含任务及标签模型、Service、事务事件和后台统计，并声明 `storage.records` 与 `jobs.manage`；生成后应根据实际需求修改或删减功能及权限。该起点目前仅支持 `web`，React 和 Vue 可从基础模板开始。模板只生成源码，不安装或授予权限；打包和运行行为尚未手动验证。

单集合记录管理需求也可以先将自然语言整理为字段声明，再生成源码：

```text
create_declarative_subapp({
  packageId: "contacts", name: "联系人", collection: "contacts",
  fields: [
    { name: "name", label: "姓名", type: "text", required: true },
    { name: "age", label: "年龄", type: "number", required: false },
    { name: "active", label: "活跃", type: "boolean", required: true }
  ]
})
```

工具只创建不存在的新目录，保存 `subapp.spec.json`，同时生成 Web 页面、Service 方法及 v3 records 模型。页面支持新增、分页、编辑和二次确认删除，编辑与删除使用记录旧值检测冲突；仅声明 `storage.records`，安装仍须用户审核。支持一个集合、最多八个文本、数字或布尔字段，文本最多 120 字符，`id` 由 Service 生成；布尔字段在表单中总有值。冲突检测不识别值变化后恢复原值的 ABA。声明文件是生成时的记录，修改它不会自动重新生成源码；修改已有模型须按现有规则编写迁移。多集合关系、复杂业务规则、后台任务和其他技术栈需要 Agent 继续编写源码，任务清单起点可提供后台任务示例。生成、安装及运行行为尚未验收。

生成后仍应调用 `inspect_subapp` 和 `diagnose_subapp`；因为页面启动会读取 Service，运行诊断需启用 `temporaryStorage` 并提供 `uiSteps`，例如对上述声明检查一次创建与列表：

```text
diagnose_subapp({
  sourceDirectory: "subapps/contacts", temporaryStorage: true,
  uiSteps: [{ action: "exists", selector: "form" }],
  setupCases: [{ method: "create_record", input: { name: "小明", active: true }, expectedSubset: { name: "小明", active: true } }],
  cases: [{ method: "list_records", input: {}, expectedSubset: { items: [{ name: "小明", active: true }] } }]
})
```

该诊断使用临时数据，不能证明真实安装、持久化或业务规则正确。

## 最小 manifest

```json
{
  "formatVersion": 1,
  "apiVersion": 1,
  "packageId": "hello-subapp",
  "packageVersion": "1.0.0",
  "name": "Hello Subapp",
  "description": "一个最小可安装的子应用。",
  "ui": { "entry": "ui/index.html" },
  "service": { "entry": "service/index.js" },
  "capabilities": []
}
```

`packageId` 必须使用小写字母、数字和连字符。版本号必须是 semver。

## 最小 UI

`ui/index.html` 可以是普通浏览器页面。它运行在 sandboxed WebContents 中，不能使用 Node、Electron、`require` 或原始 IPC。

```html
<!doctype html>
<html lang="zh-CN">
  <meta charset="utf-8">
  <title>Hello Subapp</title>
  <body><main><h1>Hello Subapp</h1><p>运行在隔离 Runtime 中。</p></main></body>
</html>
```

## 最小 Service

Service 也运行在 sandbox 中。没有 Service 逻辑时可以不提供源码，构建器会生成空的 Service；声明工具、Service 方法或后台任务时必须提供 `service/index.ts`。Manifest 里的 `service/index.js` 是构建后的入口。

Service 的模块和依赖必须包含在源码目录内；构建时只加载源码快照中的文件，不联网安装依赖，也不自动加载 `tsconfig.json`。源码快照和生成的 UI/Service bundle 分别有 20 MiB 上限，超过限制会拒绝构建。

有业务逻辑或持久化需求时，可参照仓库中的 `subapps/task-board/`：在 manifest 的 `service.methods` 声明方法、输入和输出 Schema、UI 调用来源及所需权限；UI 通过 `piSubapp.service.call` 调用，Service 通过 `piSubapp.service.handle` 注册处理。新应用可使用 `formatVersion: 2`，将托管存储写入放在 Service 中。每次调用使用独立执行环境，跨调用状态应保存在托管存储中。

后台任务按需启用：声明 `jobs.manage`，Service 注册 `jobs.handle`，由 UI 提交任务。可用 `supports("jobs.scheduleRecurring")` 检查周期任务支持，间隔为 1 分钟至 30 天；恢复时仅补跑一个到期周期并跳过其余错过的周期。可用 `supports("jobs.idempotency")` 检查提交去重支持。宿主关闭期间不执行，恢复时任务可能重复，周期任务的每次执行可使用 `job.occurrenceId` 处理业务幂等。

需要数据约束或业务事件时可使用 `formatVersion: 3`，参考任务清单示例中的 `recordModels`、`storageSchemaVersion`、`storageMigrations` 和 `jobEvents`。记录模型可校验字段、键与同实例记录引用；模型变化需提高版本并提供连续的声明式字段迁移。KV 可声明 `renameKvKey`、`removeKvKey` 和 `setKvDefault`；可选 `scope` 指定 `installation`、`workspace` 或 `conversation`，省略时只作用于 installation，其他 scope 只迁移已有命名空间。迁移须声明并获得相应存储权限；应用 SDK 当前仍只访问 installation 存储。可对记录字段引用的同 scope JSON Blob 声明 `renameBlobJsonField`、`removeBlobJsonField` 或 `setBlobJsonDefault`；二进制 Blob 可用 `spliceBlobBytes` 校验并替换指定偏移的字节。这些迁移需要 `storage.records` 与 `storage.blobs`，并受大小和内容限制。本地 UI 的 `jobs.emitEvent` 与写入不具备原子性；有原子登记需求时，检查 `supports("storage.records.transactionAndEmit")`，由获 `storage.records` 和 `jobs.manage` 授权的 Service 使用该接口；由 UI 调用的 Service 方法也必须在 `requiredCapabilities` 声明这两项。需要同时原子操作 KV 和 records 时，获两项存储授权的 Service 可检查并使用 `storage.transaction`；若要根据读取结果决定写入，可检测 `storage.transaction.callback` 并使用 `storage.runTransaction`，显式处理版本冲突且避免在回调中执行外部副作用；可检测 `storage.transaction.callback.query` 使用 `tx.records.query` 查询暂存写入；同时登记事件可使用 `storage.transactionAndEmit`，或检测 `storage.transaction.callback.emit` 后用 `runTransactionAndEmit` 的回调返回声明式事件，均还须 `jobs.manage`。这些接口仅适用于 Service。待投递事件受配额和当前事件声明约束，任务仍可能重复执行。混合事务、迁移及事件恢复的实际行为尚未在本轮验证；不要假设支持任意 SQL、任意二进制 Blob 变换或外部事件订阅。

```js
// 需要后台任务时才调用 window.piSubapp.jobs.handle(...)。
```

## React、Vue 与 UI 构建

保留原有的静态 `ui/index.html` 模式。需要编译 UI 时，提供唯一的 `ui/src/main.ts`、`main.tsx`、`main.js` 或 `main.jsx`，并在 `ui/index.html` 中通过 `<script src="./app.js"></script>` 加载产物。通过源码 import CSS 时，还须在 HTML 中添加 `<link rel="stylesheet" href="./app.css">`；也可以直接使用 `ui/` 下的静态样式表。编译模式不将 `ui/src/` 复制到安装包。

构建器使用宿主固定的 esbuild 0.28.2、React 和 React DOM 19.3.1、Vue 3.5.30；支持 `react`、`react-dom/client`、`react/jsx-runtime` 和 `vue` 导入。Vue 使用 JS/TS 渲染函数，不支持 `.vue` 单文件组件。其他依赖须在源码快照内，构建时不联网、不安装依赖、不执行安装脚本，也不自动读取 tsconfig。构建不进行 TypeScript 类型检查。

## 独立 AI 会话

Service 可在获得 `ai.run` 授权后调用 `piSubapp.ai.run`。非 `analysis` profile 在 `workspace.read` 授权范围内可使用 `read_workspace`；`coding-networked` 和 `automation` 默认可使用 GET `fetch_network`，不需要网络授权。UI–Service 调用的方法仍须声明其他受控能力。工具响应最多 64 KiB，读取的文件及网络内容是不可信数据且会进入独立会话和模型上下文；历史不会随撤权自动删除。网络代理会跟随重定向。

仅在 macOS，`coding-workspace`、`coding-git`、`coding-networked` 和 `automation` 在获得 `workspace.write` 后可请求 `create_workspace_file`：scope 须包含当前 `workspace:<id>`，可另列工作区相对目录收窄范围；目标父目录须已存在，每次须用户确认，只能创建最多 4 KiB 的新文本文件。中断或失败可能留下空文件或不完整文件。

同时获得 `workspace.read` 和 `workspace.write` 时，独立会话可请求 `replace_workspace_file`，两个 scope 均须覆盖目标父目录；UI–Service 方法须声明两项能力。每次用户确认前提供完整旧内容和新内容，各不超过 4 KiB，宿主会比较旧字节及文件状态，再以同目录临时文件替换。只支持当前用户拥有、单硬链接、无特殊权限位、文件标志、扩展属性或 ACL 的普通文件；目录继承 ACL 时也会拒绝。两种确认框提供内容和摘要，但原生界面能否完整显示尚未验证。中断时可能残留临时文件或产生结果未知的替换；最终状态比较与重命名之间仍有竞态，不能防止同一系统用户并发更换路径，也不保证断电持久性。

`coding-git`、`coding-networked` 和 `automation` 在获得 `command.run` 后可请求 `inspect_git_status`：scope 须同时包含当前 `workspace:<id>` 和 `command:git-status`，不能声明目录范围；仅执行系统 Git 读取已跟踪文件状态。

上述 profile 同时获得 `command.run` 和 `workspace.read` 时，可请求 `run_readonly_command`，只允许 `cat`、`grep`、`head`、`tail`、`wc`、`cut`、`sort`、`uniq`、`diff`。`command.run` scope 须包含当前 `workspace:<id>` 和对应的 `command:<程序名>`；工作区可读取范围由 `workspace.read` scope 决定。参数直接传递，不经过 shell；最多 32 项、每项 1024 字节、合计 8192 字节，不接受控制字符。退出码及标准输出、标准错误会返回，合计输出最多 64 KiB。沙箱允许读取运行所需系统目录，禁止网络、文件写入及创建子进程；不承诺 CPU 或内存硬限制。每次均需确认，确认框能否完整展示长参数尚未验证；确认及执行受总时限约束，授权或 scope 变化、取消、程序或沙箱不可用时拒绝或终止。读取范围的路径状态在校验后仍可能被同一系统用户并发改变。上述新增代理、沙箱及确认行为尚未验证。

运行时默认可联网，无需声明或授权网络域名、方法，也无需逐次确认。UI 和 Service 可使用浏览器 `fetch`、WebSocket，受目标服务器 CORS 与应用自身 CSP 约束。SDK 的 `network.fetch(url, method)` 支持重定向，仅接受地址和方法，不支持请求体或自定义请求头，并保留并发、超时和响应大小限制。外部 iframe 和顶层外部 UI 仍需 `external.embed` 授权。

需要结构化结果时，先检查 `piSubapp.supports("ai.run.outputSchema")`，然后在第四个参数提供 `{ outputSchema }`，并在 prompt 中要求模型只输出符合 Schema 的 JSON。Host 验证 Schema、JSON 大小和内容，成功后 `output` 为 JSON 字符串；不带此选项的旧调用保持原有返回格式。Schema 支持与 Service 方法相同的有限 JSON Schema 子集。无论校验是否成功，已产生的模型用量仍会计入；业务规则和外部副作用仍由 Service 负责。新 AI 代理和输出校验尚未进行行为验证。

## 构建与安装

Agent 写完这些文件后，可先调用 `inspect_subapp({ sourceDirectory: "subapps/hello-subapp" })`。它检查 manifest、隔离构建及静态包，返回检查阶段和结果，不签名、不发布、不运行应用。编译失败时尽可能报告依赖无法解析、语法或通用编译错误类别及有限的源码位置；不返回编译器回显的源码和绝对路径，无法分类时仍返回通用提示。如果 manifest 声明 `ai.run` 而平台启动时没有模型配置，检查结果会给出 `ai_runner_unconfigured` 提示；有配置也不代表模型凭证或服务可用，此检查不调用模型。新增提示尚未行为验证。

可选的 `diagnose_subapp` 会重新构建源码并在临时内存 Session 启动本地 UI 和 Service，例如：

```text
diagnose_subapp({
  sourceDirectory: "subapps/hello-subapp",
  cases: [{ method: "greet", input: { name: "小明" }, expected: { message: "你好，小明" } }]
})
```

诊断不创建安装记录，默认拒绝所有 SDK 能力和外部网络；没有指定页面步骤时，UI 不能在诊断期间自动调用 Service。可选设置 `temporaryStorage: true`：在构建任务的临时目录使用独立空的存储，按 manifest 声明提供 `storage.kv`、`storage.records` 和 `storage.blobs`，并按 Service 方法的 `requiredCapabilities` 收窄授权。同一次诊断内的用例按顺序共享临时数据，结束时关闭存储并尝试清理；进程异常退出时可能遗留临时目录。此模式不会使用真实 installation 数据或真实 grant。

可选的 `uiSteps` 依次执行最多八次固定页面操作：`fill` 填写文本框、`click` 点击、`exists` 断言元素存在、`textIncludes` 断言元素包含非空文本；每步指定 CSS `selector`，`fill` 和 `textIncludes` 还须提供 `value`。每步等待最多三秒，后续步骤在失败后跳过。指定页面步骤后，页面启动和交互可调用 Service，最多 16 次，每次限时三秒；诊断等待已观察到的调用空闲再执行准备方法，页面步骤结束后关闭后续页面调用并等待已发出的调用和临时事件任务。页面延迟发起的调用可能在交互阶段结束后被拒绝；页面的 Service 调用失败或超限会标记诊断不完整。临时存储模式允许页面查看临时任务状态，但不提供页面创建、取消或定时任务操作。页面初始化发生在 `setupCases` 之前，若准备方法修改数据，页面需要自行刷新才能反映变化。此功能和隔离边界尚未行为验证，不覆盖真实授权或重启恢复。

例如使用默认 Web 模板检查页面到 Service 的调用：

```text
diagnose_subapp({
  sourceDirectory: "subapps/hello-subapp",
  uiSteps: [
    { action: "fill", selector: "input[name=name]", value: "小明" },
    { action: "click", selector: "form button" },
    { action: "textIncludes", selector: "[role=status]", value: "你好，小明" }
  ]
})
```

可提供 `jobInput`，由独立临时的 `SubappJobScheduler` 排队并执行一次应用的 `jobs.handle`；后续 Service 用例可以读取它在临时存储中的结果。启用临时存储且 manifest 声明 `jobs.manage` 时，Service 可在诊断中登记声明式事务事件；每个用例后等待临时事件投递和 Job 执行，结果中的 `eventJobs` 报告状态及数量。临时调度器合计最多保留四个应用任务，等待限时三秒，超时后还需等待任务终止和清理。结果中的 `mode: "temporary-scheduler"` 表示使用临时调度器，而不是生产任务队列；不覆盖重试、周期和重启恢复。可选 `networkFixtures` 提供最多四个精确匹配 URL 和方法的模拟响应；无需声明网络 scope，模拟请求最多 32 次，其他网络请求均被拒绝。响应必须由调用者提供，诊断不会发送真实网络请求。

可选 `aiFixtures` 为最多四个 AI 请求提供模拟输出，每项包含 `sessionName`、`profile`、`prompt` 和 `output`，前面三项须与 Service 调用精确匹配，manifest 和调用方法都须声明 `ai.run`。模拟请求最多 32 次，未匹配的请求被拒绝；若调用提供 `outputSchema`，仍使用 SDK 的 JSON 和 Schema 校验。`aiMode` 和 `aiFixtureRequests` 报告模式及成功匹配次数；`aiFixturesUsed` 和 `networkFixturesUsed` 分别统计使用过的不同模拟响应，任一提供的响应未被使用时标记诊断不完整。这里不会调用模型、创建真实 AI 会话或执行 AI 工具，因此不能验证模型、工具、配额和真实授权行为；模拟内容由调用者提供，尚未行为验证。其他平台能力仍被拒绝。

例如检查任务清单在空存储下的读取：

```text
diagnose_subapp({
  sourceDirectory: "subapps/task-board",
  temporaryStorage: true,
  cases: [{ method: "list_tasks", input: {}, expected: [] }]
})
```

需要先准备临时数据时，可用 `setupCases` 指定 Job 前执行的 Service 方法，再由 `cases` 检查 Job 后的结果；两组与 Job 按顺序共享同一次诊断的临时存储。任一准备用例失败或跳过时，剩余准备、Job 和后续用例会跳过；指定的 Job 未完成时也会跳过后续用例，避免把不完整准备当作成功。两组 Service 用例合计最多四个，每次调用限时三秒。可用 `expected` 精确比较 JSON 输出，或使用 `expectedSubset` 只比较对象中指定的字段；数组仍须长度与顺序完全一致，原始值须相等，两种预期不能同时使用。这可检查包含随机 ID 的结果；部分匹配并不验证被省略的字段。需要当前模式未提供的 capability 的方法标记为跳过并列出缺少的能力，常见失败码附带修复提示。

编写断言前应先核对方法的实际返回结构。返回值包含当前时间或随机 ID 等动态字段时，使用 `expectedSubset` 检查稳定字段，不要将动态字段设为空字符串或其他占位值。例如，`{ projects: [], generatedAt: 当前时间 }` 可用 `expectedSubset: { projects: [] }` 检查。失败时诊断文本会列出用例、错误码和首个不一致字段的位置，不展示 Service 返回值；下游被跳过的步骤不代表它们已经通过。根据具体原因修改断言或实现后再重试，避免重复消耗失败次数。

同一个 SubApp 同时只能执行一个 UI Service 调用；并发请求会得到 `busy`。页面应按顺序等待调用完成，避免同一次交互同时触发点击回调和副作用重复刷新。页面诊断会给出失败方法及错误码，不包含调用参数或返回数据。

用例可用 `saveAs` 命名成功结果，再用后续用例的 `bindings` 引用它：每项包含 `from`、`sourcePath` 和 `targetPath`，路径是字符串键和数字下标数组，空数组表示整个值。目标路径必须已存在；最多八项绑定、每条路径最多 16 段，禁止 `__proto__`、`prototype` 和 `constructor`。结果仅在临时内存中保存，不返回内容；失败或跳过的结果不可引用，绑定后的输入仍须符合 JSON 大小限制和方法 Schema。`jobBindings` 使用相同格式，但只能引用 `setupCases` 的结果；绑定失败会报告 `invalid_binding` 并跳过依赖 Job 的后续用例。

例如，任务清单的创建结果包含随机 ID，可在后续更新用例中引用，并等待其声明的事务事件：

```text
diagnose_subapp({
  sourceDirectory: "subapps/task-board",
  temporaryStorage: true,
  expectedEventJobs: 2,
  setupCases: [{ method: "create_task", input: { title: "整理资料" }, expectedSubset: { title: "整理资料" }, saveAs: "created" }],
  cases: [
    { method: "update_task", input: { expected: { id: "占位", title: "整理资料" }, title: "完成整理", labels: [] }, bindings: [{ from: "created", sourcePath: ["id"], targetPath: ["expected", "id"] }], expectedSubset: { ok: true } },
    { method: "list_tasks", input: {}, expectedSubset: [{ title: "完成整理" }] },
    { method: "create_task", input: { title: "" }, expectedError: "invalid_argument" }
  ]
})
```

`expectedEventJobs` 可断言进入临时调度器的事务事件任务数量，范围为 0 至 4；需要临时存储和声明 `jobs.manage`，未启用调度器时不会把缺失结果当作零。任务执行失败仍会单独报告失败。该断言不代表生产事件队列或重启恢复通过。

`expectedError` 可断言 `invalid_argument`、`undeclared` 或 `execution_failed`，与 `expected`、`expectedSubset` 和 `saveAs` 互斥。`execution_failed` 只表示方法未注册或执行失败，不能证明具体业务错误；方法失败前仍可能已有副作用。缺少临时能力的用例仍标记跳过，不把它当作错误断言通过；被拒绝的 SDK 请求和控制台错误仍会使诊断不完整。

启动限时八秒，返回存储和网络模式、临时能力、Job 状态、启动状态、观察到的控制台错误数量及有限的包内文件行号、被拒绝的 SDK 请求数量、预期断言数量和两组用例结果；不返回控制台日志内容。没有预期断言、用例跳过、请求被拒绝或出现控制台错误时会标记 `diagnosticIncomplete`，提醒检查详情。行号对应构建产物，控制台错误可能由无授权环境引起，数量也不代表完整捕获；启动成功不代表业务正确。顶层外部 UI 不支持此诊断。

每类检查在同一扩展实例中，对同一源码目录限制 15 分钟内最多三次失败，成功后清除计数；运行诊断同一进程最多并发一次、总共 16 次。这些限制不是跨进程安全配额。新运行诊断、隔离及清理行为尚未手动验证，不能据此声称真实授权、数据或网络行为通过。检查后调用：

```text
prepare_subapp_install({ sourceDirectory: "subapps/hello-subapp" })
```

Host 会执行隔离构建并创建 candidate，返回结构化候选信息或失败阶段；候选不代表运行验证通过。主窗口自动弹出安装确认；只有用户确认后才会生成 grant、installation 并启动 Runtime。

## 安全规则

- Agent 不能直接安装、授权或启动 Subapp；
- Subapp 只能请求 manifest 声明的 capability，用户在确认页决定最终 grant；
- 生产包还需要 Host 信任的 Ed25519 发布者签名；
- 不能从 `subapps/` 以外的路径构建安装候选。

授予 `workspace.read` 后，单次读取只接受普通文件且最多返回 1 MiB；目录列表最多返回 5000 项。超出限制会返回错误，应用应缩小访问范围。

## 模型选择

已获 `ai.run` 授权的应用，可在左侧应用名称的「…」菜单中选择模型；选择按安装实例保存，重启后仍生效。选择「使用默认模型」后，后续调用跟随宿主模型设置。正在运行的调用继续使用启动时选择的模型。

现有应用无需更改代码：原有 `ai.run(sessionName, profile, prompt)` 会使用该应用选择的模型。应用自己的模型选择器也可使用 SDK（需先声明并获得 `ai.run`）：

```js
if (window.piSubapp.supports("ai.models")) {
  const { models, modelId } = await window.piSubapp.ai.models()
  // models: [{ id, name }]；modelId 是当前应用默认模型，可能不存在。
}

// 只能在 Service 中调用；modelId 必须来自宿主模型目录。
const result = await window.piSubapp.ai.run("default", "analysis", "请分析需求", {
  modelId: "用户选择的模型 ID",
})
```

`ai.models()` 可在本地 UI 或 Service 调用，只返回模型 ID、名称和当前默认值，不返回密钥或网关地址。若选择器位于 UI，需通过已声明的 Service 方法传递 `modelId`。显式 `modelId` 只影响本次调用；省略时使用应用选择，再回退到宿主默认模型。旧版本宿主可通过 `supports("ai.run.modelId")` 检测兼容性。

宿主模型目录或凭据变化后，原有选择可能不可用：此时调用会报错，用户可重新选择模型或恢复默认。模型调用仍在独立会话中执行，并受原有权限与资源限制约束。

运行诊断不访问真实模型。提供 AI 模拟响应时，`ai.models()` 返回 `diagnostic-model`；未提供时返回空目录。模拟结果不能证明真实模型可用。

## 嵌入外部 HTTPS 页面

如果子应用需要嵌入学工系统、管理后台等第三方页面，必须显式声明 `external.embed` 与允许的 origin。Host 只放行这些 origin，第三方页面仍不能访问 WorkPi 主窗口或 Subapp SDK。

```json
{
  "embedOrigins": ["https://app.example.com"],
  "embedRedirectOrigins": ["https://sso.example.com"],
  "capabilities": [{
    "name": "external.embed",
    "required": true,
    "reason": "在子应用内嵌示例系统；登录态保存在独立会话中。",
    "scopes": ["origin:https://app.example.com", "redirect:https://sso.example.com"]
  }]
}
```

`embedOrigins` 是允许加载的 iframe 入口；`embedRedirectOrigins` 只能由 iframe 在登录等流程中跳转，不会成为新的应用入口。页面还需在自身 CSP 中列出相同 origin，例如：

```html
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-src https://app.example.com https://sso.example.com; object-src 'none'" />
```

第三方页面使用独立的持久 session，不会读取 WorkPi 主窗口的登录态；弹窗和文件下载默认拒绝。

顶层 `externalUi` 不注入 Subapp preload，因此页面也无法调用 `window.piSubapp` 或获取 Host 能力。

如果目标站点通过 `X-Frame-Options` 或 CSP `frame-ancestors` 禁止 iframe，而业务需要把它当作一个完整 Web 应用打开，可以增加顶层 `externalUi`：

```json
{
  "embedOrigins": ["https://app.example.com"],
  "embedRedirectOrigins": ["https://sso.example.com"],
  "externalUi": { "url": "https://app.example.com/dashboard" }
}
```

这种模式不经过 iframe，URL 直接成为 Subapp UI 的顶层页面，因此不受站点 frame 限制；它仍只允许声明的 origin、使用独立登录会话，并禁止打开任意新窗口和下载文件。

如果外部页面不需要自定义本地界面和 Service，源码目录只需 `manifest.json`；构建器会生成兼容现有安装包格式的空入口。

已提供 TeacherDesk 示例：

```text
subapps/teacherdesk
```

重启主进程后，可在对话中让 Agent 执行 `prepare_subapp_install({ sourceDirectory: "subapps/teacherdesk" })`，再在主窗口确认 `external.embed` 权限并安装。第一次打开会在独立会话中进入 SSO 登录，登录态会保留到该子应用自己的持久 session。
