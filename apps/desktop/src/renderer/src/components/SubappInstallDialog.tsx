import { useEffect, useMemo, useState } from "react"

import type { SubappCapabilityName, SubappInstallReview } from "@pi/shared-types"

type Props = { candidateId: string; onClose: () => void }

export function SubappInstallDialog({ candidateId, onClose }: Props) {
  const [review, setReview] = useState<SubappInstallReview>()
  const [grants, setGrants] = useState<ReadonlySet<SubappCapabilityName>>(new Set())
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const bridge = window.pi?.subapps
  useEffect(() => {
    if (bridge === undefined) { setError("安装确认桥不可用。"); return }
    void bridge.getInstallReview(candidateId).then(value => {
      setReview(value)
      setGrants(new Set(value.manifest.capabilities.filter(item => item.required).map(item => item.name)))
    }).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [bridge, candidateId])
  const expires = useMemo(() => review === undefined ? "" : new Date(review.expiresAt).toLocaleString(), [review])
  const confirm = async (): Promise<void> => {
    setBusy(true); setError(undefined)
    try {
      if (bridge === undefined) throw new Error("安装确认桥不可用。")
      await bridge.confirmInstall({ candidateId, grantedCapabilities: [...grants] })
      onClose()
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  return <div className="subapp-install-backdrop" role="dialog" aria-modal="true" aria-label="安装子应用">
    <section className="subapp-install-dialog">
      <h2>{review?.manifest.name ?? "读取安装信息"}</h2>
      {review !== undefined && <>
        <p>{review.manifest.description}</p><p>版本：{review.manifest.packageVersion} · 确认截止：{expires}</p><p>发布者：{review.trust.status === "trusted" ? `已验证签名（${review.trust.publisherKeyId}）` : "未签名（仅在 Host 开发策略允许时可安装）"}</p>
        <h3>请求的能力</h3>
        {review.manifest.capabilities.map(capability => <label key={capability.name} className="subapp-capability"><input type="checkbox" checked={grants.has(capability.name)} disabled={capability.required || busy} onChange={() => setGrants(current => { const next = new Set(current); if (next.has(capability.name)) next.delete(capability.name); else next.add(capability.name); return next })} /> <b>{capability.name}</b>{capability.required ? "（必需）" : "（可选）"}<small>{capability.reason}</small></label>)}
        <footer><button onClick={onClose} disabled={busy}>取消</button><button onClick={() => void confirm()} disabled={busy}>{busy ? "正在安装…" : "确认安装"}</button></footer>
      </>}
      {error !== undefined && <p role="alert">{error}</p>}
    </section>
  </div>
}
