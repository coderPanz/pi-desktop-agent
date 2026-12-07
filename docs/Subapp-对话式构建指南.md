# 对话式构建 Subapp 指南

主对话可以使用 `prepare_subapp_install` 将当前 workspace 中的 Subapp 源码变成一个待用户确认的安装候选。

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

Service 也运行在 sandbox 中。没有 Service 逻辑时可以不提供源码，构建器会生成空的 Service；声明工具时必须提供 `service/index.ts`。Manifest 里的 `service/index.js` 是构建后的入口。

Service 的模块和依赖必须包含在源码目录内；构建时只加载源码快照中的文件，不联网安装依赖，也不自动加载 `tsconfig.json`。源码及生成的 UI/Service bundle 各有 20 MiB 上限，超过限制会拒绝构建。

有业务逻辑或持久化需求时，可参照仓库中的 `subapps/task-board/`：在 manifest 的 `service.methods` 声明方法、输入和输出 Schema、UI 调用来源及所需权限；UI 通过 `piSubapp.service.call` 调用，Service 通过 `piSubapp.service.handle` 注册处理。新应用可使用 `formatVersion: 2`，将托管存储写入放在 Service 中。每次调用使用独立执行环境，跨调用状态应保存在托管存储中。

后台任务按需启用：声明 `jobs.manage`，Service 注册 `jobs.handle`，由 UI 提交任务。可用 `supports("jobs.scheduleRecurring")` 检查周期任务支持，间隔为 1 分钟至 30 天；恢复时仅补跑一个到期周期并跳过其余错过的周期。可用 `supports("jobs.idempotency")` 检查提交去重支持。宿主关闭期间不执行，恢复时任务可能重复，周期任务的每次执行可使用 `job.occurrenceId` 处理业务幂等。

需要数据约束或业务事件时可使用 `formatVersion: 3`，参考任务清单示例中的 `recordModels`、`storageSchemaVersion`、`storageMigrations` 和 `jobEvents`。记录模型可校验字段、键与同实例记录引用；模型变化需提高版本并提供连续的声明式字段迁移。KV 可声明 `renameKvKey`、`removeKvKey` 和 `setKvDefault`；可选 `scope` 指定 `installation`、`workspace` 或 `conversation`，省略时只作用于 installation，其他 scope 只迁移已有命名空间。迁移须声明并获得相应存储权限；应用 SDK 当前仍只访问 installation 存储。可对记录字段引用的同 scope JSON Blob 声明 `renameBlobJsonField`、`removeBlobJsonField` 或 `setBlobJsonDefault`；二进制 Blob 可用 `spliceBlobBytes` 校验并替换指定偏移的字节。这些迁移需要 `storage.records` 与 `storage.blobs`，并受大小和内容限制。本地 UI 的 `jobs.emitEvent` 与写入不具备原子性；有原子登记需求时，检查 `supports("storage.records.transactionAndEmit")`，由获 `storage.records` 和 `jobs.manage` 授权的 Service 使用该接口；由 UI 调用的 Service 方法也必须在 `requiredCapabilities` 声明这两项。需要同时原子操作 KV 和 records 时，获两项存储授权的 Service 可检查并使用 `storage.transaction`；若要根据读取结果决定写入，可检测 `storage.transaction.callback` 并使用 `storage.runTransaction`，显式处理版本冲突且避免在回调中执行外部副作用；可检测 `storage.transaction.callback.query` 使用 `tx.records.query` 查询暂存写入；同时登记事件可使用 `storage.transactionAndEmit`，或检测 `storage.transaction.callback.emit` 后用 `runTransactionAndEmit` 的回调返回声明式事件，均还须 `jobs.manage`。这些接口仅适用于 Service。待投递事件受配额和当前事件声明约束，任务仍可能重复执行。混合事务、迁移及事件恢复的实际行为尚未在本轮验证；不要假设支持任意 SQL、任意二进制 Blob 变换或外部事件订阅。

```js
// 需要后台任务时才调用 window.piSubapp.jobs.handle(...)。
```

## 构建与安装

Agent 写完这些文件后调用：

```text
prepare_subapp_install({ sourceDirectory: "subapps/hello-subapp" })
```

Host 会执行隔离构建并创建 candidate。主窗口自动弹出安装确认；只有用户确认后才会生成 grant、installation 并启动 Runtime。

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

如果外部页面不需要自定义本地界面和 Service，源码目录只需 `manifest.json`；构建器会生成兼容现有安装包格式的空入口。使用 React、Vue 等框架时，需要先将 UI 构建为静态文件放进 `ui/`，宿主不会编译 UI 源码。

已提供 TeacherDesk 示例：

```text
subapps/teacherdesk
```

重启主进程后，可在对话中让 Agent 执行 `prepare_subapp_install({ sourceDirectory: "subapps/teacherdesk" })`，再在主窗口确认 `external.embed` 权限并安装。第一次打开会在独立会话中进入 SSO 登录，登录态会保留到该子应用自己的持久 session。
