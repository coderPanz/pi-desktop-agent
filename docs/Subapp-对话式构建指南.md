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

创建新应用时可调用 `create_subapp_template({ packageId: "hello-subapp", name: "Hello Subapp", framework: "web" })`，`framework` 也可为 `react` 或 `vue`。工具只创建新目录，不覆盖现有源码；模板包含一个无额外权限的 `greet` Service 方法。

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

Service 可在获得 `ai.run` 授权后调用 `piSubapp.ai.run`。非 `analysis` profile 在 `workspace.read` 授权范围内可使用 `read_workspace`；`coding-networked` 和 `automation` 在 `network.fetch` 的 host 和 GET 授权范围内可使用 `fetch_network`。UI–Service 调用的方法还须在 `requiredCapabilities` 声明相关能力。工具响应最多 64 KiB，读取的文件及网络内容是不可信数据且会进入独立会话和模型上下文；历史不会随撤权自动删除。网络代理不跟随重定向。

仅在 macOS，`coding-workspace`、`coding-git`、`coding-networked` 和 `automation` 在获得 `workspace.write` 后可请求 `create_workspace_file`：scope 须包含当前 `workspace:<id>`，可另列工作区相对目录收窄范围；目标父目录须已存在，每次须用户确认，只能创建最多 4 KiB 的新文本文件，不能覆盖。确认界面提供路径、内容和摘要，但原生界面的显示效果尚未验证；中断或失败可能留下空文件或不完整文件。`coding-git`、`coding-networked` 和 `automation` 在获得 `command.run` 后可请求 `inspect_git_status`：scope 须同时包含当前 `workspace:<id>` 和 `command:git-status`，不能声明目录范围；仅执行系统 Git 读取已跟踪文件状态，不能执行其他命令。确认和执行有时限，授权或 scope 变化时拒绝执行；系统 Git 或沙箱不可用时会失败。上述新增代理、沙箱及确认行为尚未验证。

SDK 的 `network.fetch` 除 GET、HEAD 外的请求需在已有 host/method 授权基础上由用户逐次确认，后台任务同样需要确认；窗口展示请求方法和地址（可能含敏感参数），确认审计不记录地址。确认限时 20 秒，取消、超时、宿主停止、撤权、审计写入失败或无法显示确认框都会拒绝请求。GET 不一定没有副作用，业务仍须自行限制。该机制不覆盖所有外部副作用，尚未行为验证。

需要结构化结果时，先检查 `piSubapp.supports("ai.run.outputSchema")`，然后在第四个参数提供 `{ outputSchema }`，并在 prompt 中要求模型只输出符合 Schema 的 JSON。Host 验证 Schema、JSON 大小和内容，成功后 `output` 为 JSON 字符串；不带此选项的旧调用保持原有返回格式。Schema 支持与 Service 方法相同的有限 JSON Schema 子集。无论校验是否成功，已产生的模型用量仍会计入；业务规则和外部副作用仍由 Service 负责。新 AI 代理和输出校验尚未进行行为验证。

## 构建与安装

Agent 写完这些文件后，可先调用 `inspect_subapp({ sourceDirectory: "subapps/hello-subapp" })`。它检查 manifest、隔离构建及静态包，返回检查阶段和结果，不签名、不发布、不运行应用。

可选的 `diagnose_subapp` 会重新构建源码并在临时内存 Session 启动本地 UI 和 Service，例如：

```text
diagnose_subapp({
  sourceDirectory: "subapps/hello-subapp",
  cases: [{ method: "greet", input: { name: "小明" }, expected: { message: "你好，小明" } }]
})
```

诊断不创建安装记录，默认拒绝所有 SDK 能力和外部网络；UI 不能在诊断期间自动调用 Service。可选设置 `temporaryStorage: true`：在构建任务的临时目录使用独立空的存储，按 manifest 声明提供 `storage.kv`、`storage.records` 和 `storage.blobs`，并按 Service 方法的 `requiredCapabilities` 收窄授权。同一次诊断内的用例按顺序共享临时数据，结束时关闭存储并尝试清理；进程异常退出时可能遗留临时目录。此模式不会使用真实 installation 数据或真实 grant。

可提供 `jobInput` 执行一次应用的 `jobs.handle`，后续 Service 用例可以读取它在临时存储中的结果；仅当 manifest 声明 `jobs.manage` 时执行，限时三秒。这不经过真实任务调度器，也不模拟排队、重试、周期或事务事件。可选 `networkFixtures` 提供最多四个精确匹配 URL 和方法的模拟响应；地址和方法须在 manifest 的 `network.fetch` scope 声明，模拟请求最多 32 次，其他网络请求均被拒绝。响应必须由调用者提供，诊断不会发送真实网络请求。其他平台能力仍被拒绝。

例如检查任务清单在空存储下的读取：

```text
diagnose_subapp({
  sourceDirectory: "subapps/task-board",
  temporaryStorage: true,
  cases: [{ method: "list_tasks", input: {}, expected: [] }]
})
```

最多执行四个方法，每次调用限时三秒，可选精确比较 JSON 输出；需要当前模式未提供的 capability 的方法标记为跳过。启动限时八秒，返回存储和网络模式、临时能力、Job 状态、启动状态、观察到的控制台错误数量及有限的包内文件行号、被拒绝的 SDK 请求数量和用例结果；不返回控制台日志内容。没有业务用例、用例跳过、请求被拒绝或出现控制台错误时会标记 `diagnosticIncomplete`，提醒检查详情。行号对应构建产物，控制台错误可能由无授权环境引起，数量也不代表完整捕获；启动成功不代表业务正确。顶层外部 UI 不支持此诊断。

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
