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
└── service/
    └── index.js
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

Service 也运行在 sandbox 中。没有后台 Job 时可保留空模块：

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
