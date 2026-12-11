import { lstat, realpath } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"

import { defineExtension, defineTool, type Extension, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable"
import { Type } from "typebox"
import type { SubappPlatform } from "./platform.ts"
import { SubappPackageError } from "./package-store.ts"
import { createSubappTemplate } from "./authoring-templates.ts"
import { createDeclarativeSubapp } from "./authoring-declarative.ts"
import { SubappBuildError } from "./package-builder.ts"
import type { SubappRuntimeDiagnosticResult } from "./electron-runtime-adapter.ts"

const schema = Type.Object({
  sourceDirectory: Type.String({ description: "Subapp 源码目录，相对当前 workspace，且必须位于 subapps/ 下。须包含 manifest.json；本地界面需要 ui/index.html，声明工具、Service 方法或后台任务需要 service/index.ts。" }),
})

const progressSchema = Type.Object({
  sourceDirectory: Type.String({ description: "本次应用的源码目录，例如 subapps/class-scheduler；同一任务的每次上报须保持一致。" }),
  name: Type.String({ minLength: 1, maxLength: 80, description: "面向用户的应用名称。" }),
  phase: Type.Union([Type.Literal("understanding"), Type.Literal("planning"), Type.Literal("building"), Type.Literal("verifying")]),
  status: Type.Union([Type.Literal("started"), Type.Literal("completed"), Type.Literal("failed")]),
  description: Type.String({ minLength: 1, maxLength: 240, description: "简述实际正在做、已做或失败的工作，不要推测结果。" }),
})

const templateSchema = Type.Object({
  packageId: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$", description: "新的 Subapp packageId；必须尚不存在。" }),
  name: Type.String({ minLength: 1, maxLength: 80, description: "面向用户的应用名称。" }),
  framework: Type.Union([Type.Literal("web"), Type.Literal("react"), Type.Literal("vue")]),
  starter: Type.Optional(Type.Union([Type.Literal("basic"), Type.Literal("task-board")], { description: "默认 basic；仅需求涉及任务、托管记录和后台统计时选择 task-board，该起点只支持 web，并声明 storage.records 和 jobs.manage。" })),
})

const declarativeSchema = Type.Object({
  packageId: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$", description: "新的 packageId；源码目录必须尚不存在。" }),
  name: Type.String({ minLength: 1, maxLength: 80, description: "应用名称。" }),
  collection: Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$", description: "本应用的记录集合名称。" }),
  fields: Type.Array(Type.Object({
    name: Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$", description: "字段名，不能是 id 或保留名称。" }),
    label: Type.String({ minLength: 1, maxLength: 80, description: "页面展示的字段名称。" }),
    type: Type.Union([Type.Literal("text"), Type.Literal("number"), Type.Literal("boolean")]),
    required: Type.Boolean(),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 8, description: "单个集合最多八个标量字段；文本最多 120 字符。" }),
}, { additionalProperties: false })

const diagnosticPathSchema = Type.Array(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Integer({ minimum: 0, maximum: 10000 })]), { maxItems: 16 })
const diagnosticBindingSchema = Type.Object({ from: Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$" }), sourcePath: diagnosticPathSchema, targetPath: diagnosticPathSchema })
const diagnosticCaseSchema = Type.Object({
  method: Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$" }),
  input: Type.Any({ description: "符合方法输入 Schema 的 JSON。" }),
  expected: Type.Optional(Type.Any({ description: "可选的完整预期 JSON 输出；所有字段和值都须精确相等。不要为时间、随机 ID 等动态字段填占位值。" })),
  expectedSubset: Type.Optional(Type.Any({ description: "可选的部分预期：对象只比较给定字段，可省略时间、随机 ID 等动态字段；数组长度和顺序精确匹配；不可与 expected 同时使用。" })),
  expectedError: Type.Optional(Type.Union([Type.Literal("invalid_argument"), Type.Literal("undeclared"), Type.Literal("execution_failed")], { description: "预期 Service 错误码，与输出预期及 saveAs 互斥；execution_failed 不区分具体业务异常。" })),
  saveAs: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$", description: "保存成功的临时结果供后续用例引用，不返回结果内容。" })),
  bindings: Type.Optional(Type.Array(diagnosticBindingSchema, { maxItems: 8, description: "将先前成功结果中的值填入本用例已有的输入路径；空路径代表整个值。" })),
})

const runtimeDiagnosticSchema = Type.Object({
  sourceDirectory: schema.properties.sourceDirectory,
  setupCases: Type.Optional(Type.Array(diagnosticCaseSchema, { maxItems: 4, description: "在 Job 前顺序执行的 Service 用例，可用于准备临时数据；与 cases 合计最多四个。" })),
  cases: Type.Optional(Type.Array(diagnosticCaseSchema, { maxItems: 4, description: "Job 后顺序执行的 Service 用例；与 setupCases 合计最多四个。" })),
  uiSteps: Type.Optional(Type.Array(Type.Object({
    action: Type.Union([Type.Literal("fill"), Type.Literal("click"), Type.Literal("exists"), Type.Literal("textIncludes")]),
    selector: Type.String({ minLength: 1, maxLength: 256, description: "页面内 CSS 选择器。" }),
    value: Type.Optional(Type.String({ maxLength: 512, description: "fill 的输入值或 textIncludes 的预期文本；其他操作不得提供。" })),
  }), { minItems: 1, maxItems: 8, description: "可选页面交互和断言，按准备 Service 用例之后、Job 与结果用例之前执行；启用时允许最多 16 次页面 Service 调用。" })),
  temporaryStorage: Type.Optional(Type.Boolean({ description: "可选地使用独立空的临时 KV、records 和 Blob 存储；不会访问真实应用数据。" })),
  networkFixtures: Type.Optional(Type.Array(Type.Object({
    url: Type.String({ maxLength: 2048 }), method: Type.String({ minLength: 1, maxLength: 64 }),
    status: Type.Integer({ minimum: 200, maximum: 599 }), body: Type.String({ maxLength: 65536 }),
  }), { maxItems: 4, description: "仅返回这些模拟响应，不请求真实网络。" })),
  aiFixtures: Type.Optional(Type.Array(Type.Object({
    sessionName: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
    profile: Type.Union([Type.Literal("analysis"), Type.Literal("coding-readonly"), Type.Literal("coding-workspace"), Type.Literal("coding-git"), Type.Literal("coding-networked"), Type.Literal("automation")]),
    prompt: Type.String({ minLength: 1, maxLength: 32768 }), output: Type.String({ maxLength: 65536 }),
  }), { maxItems: 4, description: "按会话名、profile 和 prompt 精确匹配的 AI 模拟响应；不调用真实模型，不运行 AI 工具。" })),
  jobInput: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选通过独立临时调度器执行一次 jobs.handle，不使用生产任务队列。" })),
  jobBindings: Type.Optional(Type.Array(diagnosticBindingSchema, { maxItems: 8, description: "将前置用例的结果填入 jobInput。" })),
  expectedEventJobs: Type.Optional(Type.Integer({ minimum: 0, maximum: 4, description: "可选断言临时事务事件 Job 数量；需要临时存储和 jobs.manage，仅统计成功进入临时调度器的事务事件。" })),
})

/** 将有限、无业务返回值的诊断摘要放入模型可见文本；详细结构仍供客户端使用。 */
const diagnosticText = (runtime: SubappRuntimeDiagnosticResult, options: { failed: boolean; incomplete: boolean; assertions: number; remainingAttempts: number; eventCountMismatch: boolean; expectedEventJobs?: number; unusedAiFixtures: boolean; unusedNetworkFixtures: boolean }): string => {
  const lines = [options.failed ? "临时 Runtime 已启动，但诊断失败。" : options.incomplete ? "临时 Runtime 已启动，但诊断不完整。" : "临时 Runtime 已启动并完成所提供的用例。"]
  const cases = (label: string, items: SubappRuntimeDiagnosticResult["cases"]): void => {
    for (const [index, item] of items.entries()) {
      if (item.status === "passed") continue
      const capabilities = item.missingCapabilities === undefined ? "" : `；缺少能力 ${item.missingCapabilities.join(", ")}`
      lines.push(`${label}[${index}] ${item.method}：${item.status}${item.code === undefined ? "" : `（${item.code}）`}${capabilities}${item.hint === undefined ? "" : `；${item.hint}`}`)
    }
  }
  cases("setupCases", runtime.setupCases)
  for (const [index, step] of runtime.uiSteps.entries()) if (step.status !== "passed") lines.push(`uiSteps[${index}] ${step.action}：${step.status}${step.code === undefined ? "" : `（${step.code}）`}`)
  if (runtime.job !== undefined && runtime.job.status !== "passed") lines.push(`Job：${runtime.job.status}${runtime.job.code === undefined ? "" : `（${runtime.job.code}）`}`)
  if (runtime.eventJobs?.status === "failed") lines.push(`事件 Job：failed${runtime.eventJobs.code === undefined ? "" : `（${runtime.eventJobs.code}）`}`)
  if (options.eventCountMismatch) lines.push(`事件 Job 数量不符：预期 ${options.expectedEventJobs}，实际 ${runtime.eventJobs?.count ?? "不可用"}。`)
  cases("cases", runtime.cases)
  if (!runtime.uiServiceSettled) lines.push("页面 Service 调用未完成。")
  if (runtime.uiServiceErrors > 0) {
    lines.push(`页面 Service 调用失败 ${runtime.uiServiceErrors} 次。`)
    for (const failure of runtime.uiServiceFailures) {
      lines.push(`页面 Service${failure.method === undefined ? "" : ` ${failure.method}`}：${failure.code}。${failure.code === "busy" ? "同一应用同时只能执行一个 Service 调用；避免重复刷新和并发请求。" : ""}`)
    }
  }
  if (runtime.consoleErrors > 0) lines.push(`页面或 Service 控制台错误 ${runtime.consoleErrors} 次。`)
  if (runtime.deniedRequests > 0) lines.push(`临时环境拒绝 ${runtime.deniedRequests} 次请求。`)
  if (options.unusedAiFixtures) lines.push("有未使用的 AI 模拟响应。")
  if (options.unusedNetworkFixtures) lines.push("有未使用的网络模拟响应。")
  if (options.assertions === 0) lines.push("未提供预期断言，不能据此验证业务行为。")
  if (options.failed) lines.push(`本源码目录剩余失败尝试次数：${options.remainingAttempts}。修正具体问题后再试，不要重复相同断言。`)
  lines.push("仅诊断临时环境，不代表真实授权、模型或完整业务验证通过。")
  return lines.join("\n")
}

/** 主对话唯一可用的 authoring 入口：只能制作安装候选，最终安装仍由用户在主窗口确认。 */
export const createSubappAuthoringExtension = (input: { platform: SubappPlatform; workspaceRoot: string; taskBoardTemplateRoot?: string; trustedSenderId: () => number; onCandidate: (candidateId: string) => void }): Extension<ToolRegistration> => {
  const inspections = new Map<string, { attempts: number; expiresAt: number }>()
  const runtimeInspections = new Map<string, { attempts: number; expiresAt: number }>()
  const workspaceScope = `workspace:${createHash("sha256").update(path.resolve(input.workspaceRoot)).digest("hex").slice(0, 24)}`
  return defineExtension({
    name: "subapp-authoring",
    sections: [{
      key: "subapp_creation_progress",
      render: () => "当用户要求创建或修改 SubApp 时，先确定 subapps/ 下的源码目录并调用 report_subapp_progress 标记需求理解开始。单集合记录管理需求可将业务字段整理为 create_declarative_subapp 的声明，自动生成模型、CRUD Service 和 Web 页面；其余需求可调用 create_subapp_template 创建 web、react 或 vue 模板，然后按需求修改 manifest、UI 和 Service。声明生成仅是起点；复杂规则、关系、后台任务或升级迁移应按需求补充，不能宣称自动覆盖。每个阶段开始、完成或失败时分别上报，phase 依次为 understanding、planning、building、verifying；同一任务始终使用相同的 sourceDirectory 和应用名称。使用 inspect_subapp 检查源码；本地 UI 还可使用 diagnose_subapp，依次执行 setupCases、uiSteps、jobInput 和 cases，前后 Service 用例合计最多四个。uiSteps 可填入、点击、断言元素或文本，启用后页面可在临时 Runtime 中调用 Service；最多八步、16 次页面 Service 调用，每步最多三秒。可选择 temporaryStorage 使用独立空存储，jobInput 和事务事件通过独立临时调度器运行，共享该临时数据；networkFixtures 和 aiFixtures 只返回显式模拟响应，不访问真实服务或模型。编写用例前先核对 Service 的实际返回结构：expected 精确匹配全部字段和数值；含时间、随机 ID 等动态字段时使用 expectedSubset 只断言稳定字段，数组长度与顺序仍须完全匹配，勿用空字符串或占位符假装动态值。前置用例失败会跳过后续步骤，应先根据失败用例的代码和字段位置修正，不要重复相同断言。可用 saveAs 保存前一个成功用例的结果，并用 bindings 的 from、sourcePath、targetPath 将值填入已有输入路径；jobBindings 只能引用 setupCases。可用 expectedError 检查非法输入、未声明方法或执行失败，但 execution_failed 不能说明具体失败原因。根据结构化诊断修复，每类检查对每个源码目录最多三次失败，达到上限应停止修复并向用户报告。运行诊断没有真实授权、真实网络、模型或生产任务队列，跳过需要其他 capability 的用例，不能声称完整业务已验证。检查后调用 prepare_subapp_install；构建安装候选不代表已经安装。普通对话无需调用该工具。",
    }, {
      key: "subapp_creation_runtime",
      render: () => [
        "SubApp 使用隔离的本地 Web UI 和按需 Service，不要假设可以启动 Node、Python、HTTP 服务器或访问 Node/Electron API。新应用优先使用 formatVersion: 2、apiVersion: 1，manifest 固定入口为 ui/index.html 和 service/index.js；源码中的 Service 入口是 service/index.ts。静态 UI 直接复制；ui/src/main.ts、main.tsx、main.js 或 main.jsx 启用固定 esbuild 构建，入口必须唯一，index.html 加载 ./app.js。内置固定 React、react-dom/client、react/jsx-runtime 和 Vue runtime；Vue 使用 JS/TS 渲染函数，不支持单文件组件。构建禁网且不安装依赖，其他源码依赖必须位于源码快照内。新模板包含 pi-controls.css 表单样式；React 模板还包含 ui/src/pi-select.tsx，可按需导入 Select，用 label、value、options、onChange 和 searchable 构建键盘可操作的自定义下拉框。无需的控件不要凭空添加。需求确实涉及任务清单、托管记录和后台统计时，可选择 create_subapp_template 的 starter: task-board 和 framework: web；它预先声明 storage.records 与 jobs.manage，按需求删减功能和权限。其他场景使用默认 basic，避免添加不必要的权限。",
        "模板还提供离线图标：React 可从 ui/src/pi-icon.tsx 导入 PiIcon，Web 可加载 ui/pi-icons.js 并使用 PiIcons.svg(name) 或 data-pi-icon 加 PiIcons.mount()；保留 ui/pi-icons-license.txt。图标按钮必须提供可访问名称。不要引入额外图标库或远程资源。",
        "应用运行时默认可联网，不必声明 network.fetch、域名或方法，也无网络操作逐次确认。UI 和 Service 可使用浏览器 fetch、WebSocket（受目标服务 CORS 和应用自身 CSP 约束）；piSubapp.network.fetch(url, method) 是只接收地址和方法的宿主代理，支持重定向，不能传请求体或自定义请求头。临时诊断只提供 networkFixtures 模拟响应，禁止访问真实网络。外部 iframe 和顶层外部 UI 仍需 external.embed 授权。",
        "普通 Web 模板还包含 pi-controls.js：在页面中引入脚本，为 select 添加 data-pi-select、为文本日期添加 data-pi-date 后调用 window.PiControls.mount()；动态修改选项或值后调用 refresh()。日期字段校验 YYYY-MM-DD；使用 novalidate 的表单必须在提交前显式检查 checkValidity()。不要用 DOM 增强器直接改写 React/Vue 受控字段，React 使用模板提供的 Select 组件。",
        "需要业务逻辑或持久化写入时，在 manifest 的 service.methods 声明方法名、inputSchema、outputSchema、allowedCallers: [\"ui\"] 和 requiredCapabilities，在 capabilities 中声明对应能力及用途；UI 使用 window.piSubapp.service.call(name, input)，Service 使用 window.piSubapp.service.handle(name, handler) 注册。输入输出必须符合声明的 JSON Schema，且只能使用 Host 支持的子集：object、array、string、number、integer、boolean、null 及其基本约束，不支持 $ref、oneOf、正则等。每次调用使用独立执行环境，跨调用状态保存在托管存储中。同一 SubApp 同时只允许一个 UI Service 调用，并发调用会返回 busy；按顺序 await 请求，避免点击处理和 useEffect 同时刷新、重复提交或在业务操作期间刷新。",
        `仅在需要 AI 时声明 ai.run；用户可在应用侧栏操作菜单选择此应用的默认模型。应用若提供自己的模型选择器，先检查 supports("ai.models") 和 supports("ai.run.modelId")，然后用 window.piSubapp.ai.models() 获取宿主模型 ID、名称和当前默认值；通过 Service 调用 ai.run(sessionName, profile, prompt, { modelId }) 指定本次模型，不传 modelId 则使用该应用的默认模型。UI 不可直接执行 ai.run，模型 ID 必须来自宿主目录，不得向应用暴露或保存宿主密钥。涉及模型结果驱动业务时先检查 supports("ai.run.outputSchema")，调用 ai.run(sessionName, profile, prompt, { outputSchema }) 并要求模型只返回 JSON，宿主会校验结果，Service 仍须执行具体业务校验。独立会话支持受限的 workspace.read、workspace.write、command.run 和 GET network.fetch 代理；工作区 scope 必须包含 ${workspaceScope}，可另加目录相对路径收窄读写；command.run scope 包含工作区和 command:git-status 或 command:<程序名>，不接受目录范围。macOS 上写入支持逐次确认后创建 4 KiB 内的新文件，或在同时取得读写授权后比对完整旧内容并替换受限普通文本文件。命令需逐次确认，只支持 Git 状态，以及同时获得 workspace.read 后使用 cat、grep、head、tail、wc、cut、sort、uniq、diff；不经 shell，沙箱禁止网络、写入及子进程，并允许读取运行所需系统目录。UI 调用方法也必须声明相关能力。不要让模型绕过用户确认或直接执行其他敏感副作用。`,
        "例如需要保存结构化记录时，声明 storage.records，由 Service 使用 window.piSubapp.storage.records.put(collection, key, value) 写入、list/get/query 读取；v2 界面不能直接写入。应用可选择 formatVersion: 3，并用 recordModels 声明 JSON Schema、keyField、标量 indexes 和引用字段 references；模型变更需提高 storageSchemaVersion 并声明连续的 storageMigrations，支持 renameField、removeField、setDefault 记录字段操作及 renameKvKey、removeKvKey、setKvDefault KV 操作；scope 可选 installation、workspace、conversation，省略为 installation，非 installation 仅迁移已有 scope；当前 SDK 仍只访问 installation 存储。可用 renameBlobJsonField、removeBlobJsonField、setBlobJsonDefault 迁移由记录顶层字段引用的同 scope 小型 JSON Blob，或用 spliceBlobBytes 在校验原字节后替换二进制片段；均需要 storage.records 和 storage.blobs，不支持任意转换脚本。迁移须声明并获得相应存储权限。只有确有后台任务需求才声明 jobs.manage，由 Service 注册 jobs.handle，UI 提交和查询任务；可选 jobs.idempotency 提供提交去重，jobs.scheduleRecurring 提供周期任务，每次执行使用 job.occurrenceId 做业务幂等。v3 可声明 jobEvents，由本地 UI 使用 jobs.emitEvent 发布；需要记录写入与事件原子登记时，获 storage.records 和 jobs.manage 授权的 Service 可检测并调用 storage.records.transactionAndEmit(actions, { name, eventId, data }, conditions)。需要同时操作 KV 和 records 时，Service 可检测并调用 storage.transaction，需同时获得 storage.kv 和 storage.records；若需根据读取结果决定写入，可检测并调用 storage.runTransaction 回调，使用 storage.transaction.callback 能力检测并处理版本冲突，回调内勿执行外部副作用；支持 storage.transaction.callback.query 时可用 tx.records.query 分页查询暂存写入；若需登记事件，可检测并调用 storage.transactionAndEmit；若事件取决于回调读取，可检测 storage.transaction.callback.emit 并用 runTransactionAndEmit 返回声明式事件；均还需 jobs.manage；UI 调用的 Service 方法须声明这些能力。事件和任务受配额约束，事件声明升级须兼容待投递事件。宿主关闭时不执行，恢复可能重复。按需声明最小权限，使用 supports 检测可选 SDK 能力，并在报告验证结果时区分静态检查与实际运行。",
      ].join("\n"),
    }],
    tools: [defineTool({
      name: "create_declarative_subapp",
      description: "根据单集合字段声明生成新的 Web 记录管理应用源码、v3 模型和 CRUD Service；只创建新目录，不安装或授予权限。复杂业务需继续修改源码。",
      parameters: declarativeSchema,
      replay: "unsafe",
      executionMode: "sequential",
      async execute(args): Promise<ToolExecutionResult> {
        try {
          const sourceDirectory = await createDeclarativeSubapp(input.workspaceRoot, args)
          return { output: [{ type: "text" as const, text: `已生成声明式记录应用源码：${sourceDirectory}。请检查业务规则并使用 inspect_subapp、diagnose_subapp；安装仍需用户确认。` }], details: { sourceDirectory, packageId: args.packageId, collection: args.collection, capabilities: ["storage.records"], runtimeVerified: false, installed: false } }
        } catch (error) {
          const message = error instanceof SubappPackageError ? error.message : "无法创建声明式应用，请检查工作区目录和权限；已有文件不会被覆盖。"
          return { isError: true, output: [{ type: "text" as const, text: message }] }
        }
      },
    }), defineTool({
      name: "create_subapp_template",
      description: "在工作区创建不覆盖已有源码的 Web、React 或 Vue 基础模板；可选择仅适用于 Web 的任务清单起点，包含记录模型和后台任务。不会安装应用。",
      parameters: templateSchema,
      replay: "unsafe",
      executionMode: "sequential",
      async execute(args) {
        try {
          const sourceDirectory = await createSubappTemplate(input.workspaceRoot, args, input.taskBoardTemplateRoot)
          return { output: [{ type: "text" as const, text: `已创建 ${args.framework} ${args.starter ?? "basic"} 模板：${sourceDirectory}。请按需求修改代码和 manifest。` }], details: { sourceDirectory, framework: args.framework, starter: args.starter ?? "basic" } }
        } catch (error) {
          const message = error instanceof SubappPackageError ? error.message : "无法创建模板，请检查工作区目录和权限；已有文件不会被覆盖。"
          return { isError: true, output: [{ type: "text" as const, text: message }] }
        }
      },
    }), defineTool({
      name: "inspect_subapp",
      description: "在隔离环境检查 Subapp manifest、构建 UI/Service 并校验包；返回结构化诊断，不发布包、不创建安装候选，也不执行应用。",
      parameters: schema,
      replay: "unsafe",
      executionMode: "sequential",
      async execute(args): Promise<ToolExecutionResult> {
        let source: string
        try { source = resolveSource(input.workspaceRoot, args.sourceDirectory) }
        catch { return { isError: true, output: [{ type: "text" as const, text: "Subapp 源码必须位于当前 workspace 的 subapps/ 目录。" }], details: { ok: false, stage: "source", remainingAttempts: 0 } } }
        const now = Date.now()
        for (const [key, state] of inspections) if (state.expiresAt <= now) inspections.delete(key)
        const previous = inspections.get(source)
        if (previous !== undefined && previous.attempts >= 3) return { isError: true, output: [{ type: "text" as const, text: "该源码目录的三次检查均未通过，请停止自动修复并报告问题。" }], details: { ok: false, stage: "limit", remainingAttempts: 0 } }
        const attempt = (previous?.attempts ?? 0) + 1
        // 不受控源码目录数量也需要上限，避免检查记录无限增长。
        if (previous === undefined && inspections.size >= 128) return { isError: true, output: [{ type: "text" as const, text: "检查记录已满，请稍后重试。" }], details: { ok: false, stage: "limit", remainingAttempts: 0 } }
        inspections.set(source, { attempts: attempt, expiresAt: previous?.expiresAt ?? now + 15 * 60_000 })
        try {
          const sourceBoundary = await assertSourceBoundary(input.workspaceRoot, source)
          const manifest = await input.platform.inspectSubapp({ source, sourceBoundary })
          inspections.delete(source)
          const usesAi = manifest.capabilities.some(capability => capability.name === "ai.run")
          const missingAiRunner = usesAi && !input.platform.aiRunnerConfigured
          const warning = missingAiRunner ? "该应用声明了 ai.run，但当前未配置 AI 模型；请先在宿主设置中配置模型。" : undefined
          return { output: [{ type: "text" as const, text: `manifest、隔离构建和包静态检查通过；应用运行与业务行为尚未验证。${warning === undefined ? "" : ` ${warning}`}` }], details: { ok: true, checks: ["manifest", "build", "bundle"], runtimeVerified: false, packageId: manifest.packageId, packageVersion: manifest.packageVersion, capabilities: manifest.capabilities.map(capability => capability.name), ...(usesAi ? { aiRunnerConfigured: input.platform.aiRunnerConfigured, aiAvailabilityVerified: false } : {}), warnings: warning === undefined ? [] : [{ code: "ai_runner_unconfigured", message: warning }] } }
        } catch (error) {
          const message = error instanceof SubappPackageError ? error.message : "无法读取源码或完成检查，请检查源码路径及本机构建环境。"
          return { isError: true, output: [{ type: "text" as const, text: `Subapp 检查失败：${message}` }], details: { ok: false, stage: error instanceof SubappBuildError ? error.stage : "source", message, remainingAttempts: 3 - attempt } }
        }
      },
    }), defineTool({
      name: "diagnose_subapp",
      description: "在无外网的临时 Runtime 中依次执行准备用例、可选页面交互、Job 和结果用例；Service 用例合计最多四个，可选择独立空存储与模拟响应，不安装、不访问真实应用数据。先确认方法返回结构；时间和随机 ID 等动态值用 expectedSubset 省略，expected 会精确比较所有字段。失败时根据文本中的具体用例和原因修正，不要重复相同断言。",
      parameters: runtimeDiagnosticSchema,
      replay: "unsafe",
      executionMode: "sequential",
      async execute(args): Promise<ToolExecutionResult> {
        let source: string
        try { source = resolveSource(input.workspaceRoot, args.sourceDirectory) }
        catch { return { isError: true, output: [{ type: "text" as const, text: "Subapp 源码必须位于当前 workspace 的 subapps/ 目录。" }], details: { ok: false, stage: "source", remainingAttempts: 0 } } }
        const now = Date.now()
        for (const [key, state] of runtimeInspections) if (state.expiresAt <= now) runtimeInspections.delete(key)
        const previous = runtimeInspections.get(source)
        if (previous !== undefined && previous.attempts >= 3) return { isError: true, output: [{ type: "text" as const, text: "该源码目录的三次运行诊断均未通过，请停止自动修复并报告问题。" }], details: { ok: false, stage: "limit", remainingAttempts: 0 } }
        if (previous === undefined && runtimeInspections.size >= 128) return { isError: true, output: [{ type: "text" as const, text: "运行诊断记录已满，请稍后重试。" }], details: { ok: false, stage: "limit", remainingAttempts: 0 } }
        const attempt = (previous?.attempts ?? 0) + 1
        runtimeInspections.set(source, { attempts: attempt, expiresAt: previous?.expiresAt ?? now + 15 * 60_000 })
        try {
          const sourceBoundary = await assertSourceBoundary(input.workspaceRoot, source)
          const result = await input.platform.diagnoseSubapp({ source, sourceBoundary, setupCases: args.setupCases, cases: args.cases ?? [], uiSteps: args.uiSteps, temporaryStorage: args.temporaryStorage, networkFixtures: args.networkFixtures, aiFixtures: args.aiFixtures, jobInput: args.jobInput, jobBindings: args.jobBindings })
          const allCases = [...result.runtime.setupCases, ...result.runtime.cases]
          const assertions = [...(args.setupCases ?? []), ...(args.cases ?? [])].filter(item => Object.hasOwn(item, "expected") || Object.hasOwn(item, "expectedSubset") || Object.hasOwn(item, "expectedError")).length + (args.uiSteps ?? []).filter(step => step.action === "exists" || step.action === "textIncludes").length + (args.expectedEventJobs === undefined ? 0 : 1)
          const eventCountMismatch = args.expectedEventJobs !== undefined && (result.runtime.eventJobs === undefined || result.runtime.eventJobs.count !== args.expectedEventJobs)
          const failed = result.runtime.job?.status === "failed" || result.runtime.eventJobs?.status === "failed" || eventCountMismatch || !result.runtime.uiServiceSettled || allCases.some(item => item.status === "failed") || result.runtime.uiSteps.some(item => item.status === "failed")
          const unusedAiFixtures = result.runtime.aiFixturesUsed < (args.aiFixtures?.length ?? 0)
          const unusedNetworkFixtures = result.runtime.networkFixturesUsed < (args.networkFixtures?.length ?? 0)
          const incomplete = result.runtime.consoleErrors > 0 || result.runtime.deniedRequests > 0 || result.runtime.uiServiceErrors > 0 || result.runtime.job?.status === "skipped" || allCases.some(item => item.status === "skipped") || result.runtime.uiSteps.some(item => item.status === "skipped") || assertions === 0 || unusedAiFixtures || unusedNetworkFixtures || (result.runtime.job === undefined && allCases.length === 0 && result.runtime.uiSteps.length === 0)
          if (!failed) runtimeInspections.delete(source)
          return {
            ...(failed ? { isError: true } : {}),
            output: [{ type: "text" as const, text: diagnosticText(result.runtime, { failed, incomplete, assertions, remainingAttempts: 3 - attempt, eventCountMismatch, expectedEventJobs: args.expectedEventJobs, unusedAiFixtures, unusedNetworkFixtures }) }],
            details: { ok: !failed, diagnosticIncomplete: incomplete, assertions, stage: "runtime", packageId: result.packageId, startup: result.runtime.startup, consoleErrors: result.runtime.consoleErrors, consoleLocations: result.runtime.consoleLocations.map(item => ({ source: item.source, line: item.line })), deniedRequests: result.runtime.deniedRequests, storageMode: result.runtime.storageMode, temporaryStorageCapabilities: result.runtime.temporaryStorageCapabilities, networkMode: result.runtime.networkMode, networkFixturesUsed: result.runtime.networkFixturesUsed, unusedNetworkFixtures, aiMode: result.runtime.aiMode, aiFixtureRequests: result.runtime.aiFixtureRequests, aiFixturesUsed: result.runtime.aiFixturesUsed, unusedAiFixtures, uiServiceCalls: result.runtime.uiServiceCalls, uiServiceErrors: result.runtime.uiServiceErrors, uiServiceFailures: result.runtime.uiServiceFailures, uiServiceSettled: result.runtime.uiServiceSettled, uiSteps: result.runtime.uiSteps, ...(result.runtime.job === undefined ? {} : { job: result.runtime.job }), ...(result.runtime.eventJobs === undefined ? {} : { eventJobs: result.runtime.eventJobs }), ...(args.expectedEventJobs === undefined ? {} : { eventJobAssertion: { expected: args.expectedEventJobs, actual: result.runtime.eventJobs?.count ?? null, matched: !eventCountMismatch } }), setupCases: result.runtime.setupCases, cases: result.runtime.cases, runtimeVerified: false, ...(failed ? { remainingAttempts: 3 - attempt } : {}) },
          }
        } catch (error) {
          const message = error instanceof SubappPackageError ? error.message : "无法完成运行诊断，请检查源码和本机构建环境。"
          return { isError: true, output: [{ type: "text" as const, text: `Subapp 诊断失败：${message}` }], details: { ok: false, stage: error instanceof SubappBuildError ? error.stage : "source", message, remainingAttempts: 3 - attempt } }
        }
      },
    }), defineTool({
      name: "prepare_subapp_install",
      description: "将 workspace/subapps/ 下已写好的 Subapp 源码构建成安装候选。不会安装、不会授予权限；成功后让用户在主窗口确认候选。",
      parameters: schema,
      replay: "unsafe",
      async execute(args): Promise<ToolExecutionResult> {
        let stage: "source" | "candidate" = "source"
        try {
          const source = resolveSource(input.workspaceRoot, args.sourceDirectory)
          const sourceBoundary = await assertSourceBoundary(input.workspaceRoot, source).catch(error => {
            if (error instanceof SubappPackageError) throw error
            throw new SubappPackageError("无法读取 Subapp 源码目录，请检查路径和权限。")
          })
          stage = "candidate"
          const candidate = await input.platform.buildInstallCandidate({ source, sourceBoundary, trustedSenderId: input.trustedSenderId() })
          input.onCandidate(candidate.candidateId)
          return { output: [{ type: "text" as const, text: `已生成 Subapp 安装候选：${candidate.candidateId}\n主窗口已打开安装确认；安装前仍需由用户审核名称、权限和发布者状态。` }], details: { ok: true, candidateId: candidate.candidateId, packageHash: candidate.packageHash, ...(candidate.manifest === undefined ? {} : { name: candidate.manifest.name }), runtimeVerified: false, confirmationRequired: true } }
        } catch (error) {
          const message = error instanceof SubappPackageError ? error.message : "无法读取源码或完成构建，请检查源码路径及本机构建环境。"
          return { isError: true, output: [{ type: "text" as const, text: `Subapp 构建失败：${message}` }], details: { ok: false, stage: error instanceof SubappBuildError ? error.stage : stage, message } }
        }
      },
    }), defineTool({
      name: "report_subapp_progress",
      description: "记录 SubApp 创建任务的实际阶段变化，供对应会话中的进度卡片展示。",
      parameters: progressSchema,
      replay: "safe",
      executionMode: "sequential",
      async execute(args) {
        const source = resolveSource(input.workspaceRoot, args.sourceDirectory)
        return {
          output: [{ type: "text" as const, text: "已记录 SubApp 创建进度。" }],
          details: { ...args, sourceDirectory: path.relative(input.workspaceRoot, source).split(path.sep).join("/") },
        }
      },
    })],
  })
}

const resolveSource = (workspaceRoot: string, requested: string): string => {
  const root = path.resolve(workspaceRoot)
  const source = path.resolve(root, requested)
  const relative = path.relative(root, source)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative) || !relative.startsWith(`subapps${path.sep}`)) throw new SubappPackageError("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
  return source
}

const assertSourceBoundary = async (workspaceRoot: string, source: string): Promise<string> => {
  const root = path.resolve(workspaceRoot)
  const workspace = await realpath(root)
  const parts = path.relative(root, source).split(path.sep)
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    const entry = await lstat(current)
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new SubappPackageError("Subapp 源码路径只能包含普通目录，不能使用符号链接。")
  }
  const allowed = path.join(workspace, "subapps")
  const actual = await realpath(source)
  if (!actual.startsWith(`${allowed}${path.sep}`)) throw new SubappPackageError("Subapp 源码必须位于当前 workspace 的 subapps/ 目录。")
  return allowed
}
