import { useEffect, useRef } from "react"
import { createPortal } from "react-dom"

import { useSubappInstallReview } from "../hooks/useSubappInstallReview.ts"
import { Icon } from "./Icon.tsx"

type Props = { candidateId: string; onClose: () => void; onInstalled?: () => void }

export function SubappInstallDialog({ candidateId, onClose, onInstalled }: Props) {
  const { review, target, targetId, grants, error, busy, selectTarget, toggleGrant, confirm, reload } = useSubappInstallReview(candidateId)
  const cancelButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    cancelButton.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [busy, onClose])

  const expires = review === undefined ? "" : new Date(review.expiresAt).toLocaleString()
  const submit = async (): Promise<void> => {
    const succeeded = await confirm()
    onInstalled?.()
    if (succeeded) onClose()
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <section
        className="flex max-h-[min(720px,calc(100dvh-32px))] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl border border-divider bg-surface text-primary shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="subapp-install-title"
        aria-describedby="subapp-install-description"
        onMouseDown={event => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-start gap-3 border-b border-divider px-5 py-4">
          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-accent/15 bg-accent/8 text-accent">
            <Icon name="shield" className="size-[18px]" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-medium tracking-wide text-accent">{target === undefined ? "安装子应用" : "升级子应用"}</p>
            <h2 id="subapp-install-title" className="mt-1 truncate text-[17px] font-semibold tracking-tight">
              {review?.manifest.name ?? "读取安装信息…"}
            </h2>
          </div>
          <button
            type="button"
            className="rounded-lg p-1.5 text-tertiary hover:bg-hover hover:text-primary disabled:opacity-40"
            aria-label="关闭安装提示"
            disabled={busy}
            onClick={onClose}
          >
            <Icon name="close" className="size-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {review === undefined ? (
            error === undefined ? <p className="py-6 text-center text-[12px] text-secondary">正在校验安装包…</p> : null
          ) : (
            <>
              <p id="subapp-install-description" className="text-[13px] leading-6 text-secondary">
                {review.manifest.description || "该子应用没有提供说明。"}
              </p>

              <dl className="mt-4 grid grid-cols-[76px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl border border-divider bg-subtle/60 px-4 py-3 text-[12px] leading-5">
                <dt className="text-tertiary">版本</dt>
                <dd className="m-0 text-primary">{review.manifest.packageVersion}</dd>
                <dt className="text-tertiary">发布者</dt>
                <dd className="m-0 break-all text-primary">
                  {review.trust.status === "trusted"
                    ? `已验证发布者签名（${review.trust.publisherKeyId}）`
                    : review.trust.status === "local"
                      ? "本机生成并签名（请审核权限和应用内容）"
                      : "未签名（仅在开发策略允许时可安装）"}
                </dd>
                <dt className="text-tertiary">确认截止</dt>
                <dd className="m-0 text-primary">{expires}</dd>
                <dt className="text-tertiary">存储写入</dt>
                <dd className="m-0 text-primary">{review.manifest.formatVersion !== 1 ? "仅 Service" : "界面和 Service"}</dd>
                <dt className="text-tertiary">网络访问</dt>
                <dd className="m-0 text-primary">默认可联网</dd>
                {review.manifest.externalUi === undefined ? null : (
                  <>
                    <dt className="text-tertiary">打开页面</dt>
                    <dd className="m-0 break-all font-mono text-[10px] leading-5 text-primary">{review.manifest.externalUi.url}</dd>
                  </>
                )}
              </dl>

              {review.unavailableUpgradeTargets > 0 ? <p className="mt-4 text-[12px] text-danger">有 {review.unavailableUpgradeTargets} 个现有实例的安装包无法验证，暂不能升级。</p> : null}
              {review.upgradeTargets.length === 0 ? null : (
                <fieldset className="mt-4 rounded-lg border border-control-border px-3 py-2 text-[12px] text-primary" disabled={busy}>
                  <legend className="px-1 text-secondary">安装方式</legend>
                  <label className="flex cursor-pointer items-center gap-2 py-1">
                    <input type="radio" name="subapp-install-target" checked={targetId === ""} onChange={() => selectTarget("")} />
                    安装为新应用
                  </label>
                    {review.upgradeTargets.map(item => (
                      <label key={item.installation.installationId} className="flex cursor-pointer items-center gap-2 py-1">
                        <input type="radio" name="subapp-install-target" checked={targetId === item.installation.installationId} onChange={() => selectTarget(item.installation.installationId)} />
                        升级 v{item.installation.packageVersion}（{item.installation.installationId.slice(0, 8)}）
                      </label>
                    ))}
                </fieldset>
              )}
              {target === undefined ? null : (
                <div className="mt-4 rounded-xl border border-divider bg-subtle/60 px-4 py-3 text-[11px] leading-5 text-secondary">
                  <p className="font-semibold text-primary">当前已授予的权限</p>
                  <p>当前存储写入：{target.storageWriteAccess === "service" ? "仅 Service" : "界面和 Service"}</p>
                  {target.storageWriteAccess === "service" && review.manifest.formatVersion === 1 ? <p className="text-danger">升级后界面可直接写入存储。</p> : null}
                  {(review.manifest.storageSchemaVersion ?? target.storageSchemaVersion) <= target.storageSchemaVersion ? null : (
                    <div className="mt-2 text-primary">
                      <p className="font-semibold">数据迁移：{target.storageSchemaVersion} → {review.manifest.storageSchemaVersion}</p>
                      <p>迁移会改变应用数据；新版本启动后不能自动恢复旧快照。</p>
                      {(review.manifest.storageMigrations ?? []).filter(step => step.from >= target.storageSchemaVersion && step.to <= (review.manifest.storageSchemaVersion ?? target.storageSchemaVersion)).map(step => (
                        <p key={step.from} className="break-all">版本 {step.from} → {step.to}：{step.operations.length === 0 ? "校验现有数据" : step.operations.map(operation => {
                          switch (operation.type) {
                            case "renameField": return `${operation.collection}.${operation.from} 重命名为 ${operation.to}`
                            case "removeField": return `删除 ${operation.collection}.${operation.field}`
                            case "setDefault": return `为 ${operation.collection}.${operation.field} 设置默认值 ${JSON.stringify(operation.value)}`
                            case "renameKvKey": return `${operation.scope ?? "installation"} KV 键 ${operation.from} 重命名为 ${operation.to}`
                            case "removeKvKey": return `删除 ${operation.scope ?? "installation"} KV 键 ${operation.key}`
                            case "setKvDefault": return `为 ${operation.scope ?? "installation"} KV 键 ${operation.key} 设置默认值 ${JSON.stringify(operation.value)}`
                            case "renameBlobJsonField": return `将 ${operation.collection}.${operation.blobField} 引用的 JSON Blob 字段 ${operation.from} 重命名为 ${operation.to}`
                            case "removeBlobJsonField": return `删除 ${operation.collection}.${operation.blobField} 引用的 JSON Blob 字段 ${operation.field}`
                            case "setBlobJsonDefault": return `为 ${operation.collection}.${operation.blobField} 引用的 JSON Blob 字段 ${operation.field} 设置默认值 ${JSON.stringify(operation.value)}`
                            case "spliceBlobBytes": return `校验并替换 ${operation.collection}.${operation.blobField} 引用的 Blob 在偏移 ${operation.offset} 处的字节`
                          }
                        }).join("；")}</p>
                      ))}
                    </div>
                  )}
                  {target.installation.grant.capabilities.filter(name => name !== "network.fetch" && name !== "network.directFetch").length === 0 ? <p>无</p> : target.installation.grant.capabilities.filter(name => name !== "network.fetch" && name !== "network.directFetch").map(name => (
                    <p key={name} className="break-all font-mono">{name}{(() => {
                      const scopes = target.installation.grant.scopedCapabilities.find(item => item.name === name)?.scopes ?? []
                      return scopes.length === 0 ? "" : `：${scopes.join("、")}`
                    })()}</p>
                  ))}
                </div>
              )}

              <div className="mt-5 flex items-end justify-between gap-3">
                <div>
                  <h3 className="text-[13px] font-semibold">请求的能力</h3>
                  <p className="mt-1 text-[11px] leading-5 text-tertiary">只授予应用实际需要的能力；取消勾选会拒绝可选权限。</p>
                </div>
                <span className="shrink-0 text-[11px] text-tertiary">{review.manifest.capabilities.filter(capability => capability.name !== "network.fetch" && capability.name !== "network.directFetch").length} 项</span>
              </div>

              <div className="mt-3 space-y-2">
                {review.manifest.capabilities.filter(capability => capability.name !== "network.fetch" && capability.name !== "network.directFetch").map(capability => {
                  const previous = target?.installation.grant.scopedCapabilities.find(item => item.name === capability.name)?.scopes ?? []
                  const added = target !== undefined && (!target.installation.grant.capabilities.includes(capability.name) || (capability.scopes ?? []).some(scope => !previous.includes(scope)))
                  return (
                  <label
                    key={capability.name}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-control-border bg-canvas px-3.5 py-3 has-[:disabled]:cursor-default"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-[var(--pi-accent)]"
                      checked={grants.has(capability.name)}
                      disabled={capability.required || busy}
                      onChange={() => toggleGrant(capability.name)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <b className="font-mono text-[12px] font-medium text-primary">{capability.name}</b>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] ${capability.required ? "bg-accent/8 text-accent" : "bg-subtle text-tertiary"}`}>
                          {capability.required ? "必需" : "可选"}
                        </span>
                        {added ? <span className="rounded bg-danger-soft px-1.5 py-0.5 text-[10px] text-danger">新增或扩大</span> : null}
                      </span>
                      <small className="mt-1 block text-[11px] leading-5 text-secondary">{capability.reason}</small>
                      {capability.scopes !== undefined && capability.scopes.length > 0 ? (
                        <code className="mt-1 block whitespace-pre-wrap break-all rounded bg-subtle px-2 py-1 text-[10px] leading-4 text-tertiary">
                          {capability.scopes.join("\n")}
                        </code>
                      ) : null}
                    </span>
                  </label>
                )})}
              </div>
            </>
          )}

          {error === undefined ? null : (
            <p role="alert" className="mt-4 rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-[12px] leading-5 text-danger">
              {error}
              <button type="button" className="ml-2 underline" disabled={busy} onClick={reload}>重新读取审核信息</button>
            </p>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-divider bg-toolbar/80 px-5 py-3.5">
          <button
            ref={cancelButton}
            type="button"
            className="rounded-lg border border-control-border bg-surface px-3.5 py-2 text-[12px] font-medium text-secondary hover:bg-subtle hover:text-primary disabled:opacity-50"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="rounded-lg bg-accent px-4 py-2 text-[12px] font-medium text-white hover:bg-accent-hover active:bg-accent-active disabled:opacity-50"
            disabled={review === undefined || busy}
            onClick={() => void submit()}
          >
            {busy ? (target === undefined ? "正在安装…" : "正在升级…") : (target === undefined ? "确认安装" : "确认升级并授权")}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  )
}
