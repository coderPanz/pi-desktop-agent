import { useCallback, useEffect, useRef, useState } from "react"
import type { SubappCapabilityName, SubappInstallReview, SubappUpgradeTarget } from "@pi/shared-types"

const initialGrants = (review: SubappInstallReview, target?: SubappUpgradeTarget): ReadonlySet<SubappCapabilityName> => new Set(
  review.manifest.capabilities.filter(capability => {
    if (capability.name === "network.fetch" || capability.name === "network.directFetch") return false
    if (capability.required) return true
    if (target === undefined || !target.installation.grant.capabilities.includes(capability.name)) return false
    const previous = target.installation.grant.scopedCapabilities.find(item => item.name === capability.name)?.scopes ?? []
    return (capability.scopes ?? []).every(scope => previous.includes(scope))
  }).map(capability => capability.name),
)

export function useSubappInstallReview(candidateId: string) {
  const [review, setReview] = useState<SubappInstallReview>()
  const [targetId, setTargetId] = useState("")
  const [grants, setGrants] = useState<ReadonlySet<SubappCapabilityName>>(new Set())
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const target = review?.upgradeTargets.find(item => item.installation.installationId === targetId)

  const reload = useCallback((): void => {
    const current = ++generation.current
    setReview(undefined)
    setError(undefined)
    const bridge = window.pi?.subapps
    if (bridge === undefined) { setError("安装确认桥不可用。"); return }
    void bridge.getInstallReview(candidateId).then(value => {
      if (current !== generation.current) return
      setReview(value)
      setTargetId("")
      setGrants(initialGrants(value))
    }).catch(reason => { if (current === generation.current) setError(reason instanceof Error ? reason.message : String(reason)) })
  }, [candidateId])

  useEffect(() => {
    reload()
    return () => { generation.current += 1 }
  }, [reload])

  const selectTarget = (id: string): void => {
    setTargetId(id)
    if (review !== undefined) setGrants(initialGrants(review, review.upgradeTargets.find(item => item.installation.installationId === id)))
    setError(undefined)
  }
  const toggleGrant = (name: SubappCapabilityName): void => {
    setGrants(current => {
      const next = new Set(current)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }
  const confirm = async (): Promise<boolean> => {
    setBusy(true)
    setError(undefined)
    try {
      const bridge = window.pi?.subapps
      if (bridge === undefined) throw new Error("安装确认桥不可用。")
      const request = { candidateId, grantedCapabilities: [...grants] }
      if (target === undefined) await bridge.confirmInstall(request)
      else await bridge.confirmUpgrade({ ...request, installationId: target.installation.installationId, reviewToken: target.reviewToken })
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    } finally { setBusy(false) }
  }
  return { review, target, targetId, grants, error, busy, selectTarget, toggleGrant, confirm, reload }
}
