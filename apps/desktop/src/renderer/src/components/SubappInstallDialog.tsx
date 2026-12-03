import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"

import type { SubappCapabilityName, SubappInstallReview } from "@pi/shared-types"

import { Icon } from "./Icon.tsx"

type Props = { candidateId: string; onClose: () => void; onInstalled?: () => void }

export function SubappInstallDialog({ candidateId, onClose, onInstalled }: Props) {
  const [review, setReview] = useState<SubappInstallReview>()
  const [grants, setGrants] = useState<ReadonlySet<SubappCapabilityName>>(new Set())
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const bridge = window.pi?.subapps
  const cancelButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (bridge === undefined) { setError("安装确认桥不可用。"); return }
    void bridge.getInstallReview(candidateId).then(value => {
      setReview(value)
      setGrants(new Set(value.manifest.capabilities.filter(item => item.required).map(item => item.name)))
    }).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [bridge, candidateId])

  useEffect(() => {
    cancelButton.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [busy, onClose])

  const expires = useMemo(() => review === undefined ? "" : new Date(review.expiresAt).toLocaleString(), [review])
  const confirm = async (): Promise<void> => {
    setBusy(true); setError(undefined)
    try {
      if (bridge === undefined) throw new Error("安装确认桥不可用。")
      await bridge.confirmInstall({ candidateId, grantedCapabilities: [...grants] })
      onInstalled?.()
      onClose()
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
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
            <p className="text-[11px] font-medium tracking-wide text-accent">安装子应用</p>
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
                {review.manifest.externalUi === undefined ? null : (
                  <>
                    <dt className="text-tertiary">打开页面</dt>
                    <dd className="m-0 break-all font-mono text-[10px] leading-5 text-primary">{review.manifest.externalUi.url}</dd>
                  </>
                )}
              </dl>

              <div className="mt-5 flex items-end justify-between gap-3">
                <div>
                  <h3 className="text-[13px] font-semibold">请求的能力</h3>
                  <p className="mt-1 text-[11px] leading-5 text-tertiary">只授予应用实际需要的能力；取消勾选会拒绝可选权限。</p>
                </div>
                <span className="shrink-0 text-[11px] text-tertiary">{review.manifest.capabilities.length} 项</span>
              </div>

              <div className="mt-3 space-y-2">
                {review.manifest.capabilities.map(capability => (
                  <label
                    key={capability.name}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-control-border bg-canvas px-3.5 py-3 has-[:disabled]:cursor-default"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-[var(--pi-accent)]"
                      checked={grants.has(capability.name)}
                      disabled={capability.required || busy}
                      onChange={() => setGrants(current => {
                        const next = new Set(current)
                        if (next.has(capability.name)) next.delete(capability.name)
                        else next.add(capability.name)
                        return next
                      })}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <b className="font-mono text-[12px] font-medium text-primary">{capability.name}</b>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] ${capability.required ? "bg-accent/8 text-accent" : "bg-subtle text-tertiary"}`}>
                          {capability.required ? "必需" : "可选"}
                        </span>
                      </span>
                      <small className="mt-1 block text-[11px] leading-5 text-secondary">{capability.reason}</small>
                      {capability.name === "external.embed" && capability.scopes !== undefined ? (
                        <code className="mt-1 block break-all rounded bg-subtle px-2 py-1 text-[10px] leading-4 text-tertiary">
                          {capability.scopes.map(scope => scope.replace(/^origin:/, "")).join("\n")}
                        </code>
                      ) : null}
                    </span>
                  </label>
                ))}
              </div>
            </>
          )}

          {error === undefined ? null : (
            <p role="alert" className="mt-4 rounded-xl border border-danger/15 bg-danger-soft px-3.5 py-2.5 text-[12px] leading-5 text-danger">
              {error}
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
            disabled={review === undefined || busy || error !== undefined}
            onClick={() => void confirm()}
          >
            {busy ? "正在安装…" : "确认安装"}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  )
}
