import { useCallback, useEffect, useRef, useState } from "react"
import type { SubappCapabilityName, SubappDiagnosticEvent, SubappInstallation, SubappJobSummary } from "@pi/shared-types"

/** 子应用侧栏、工坊和主进程视图的操作入口。 */
export function useSubapps(hostLoaded: boolean, onError: (message: string) => void) {
  const uiGeneration = useRef(0)
  const refreshGeneration = useRef(0)
  const candidateRef = useRef(new URLSearchParams(window.location.search).get("subappInstall"))
  const [installations, setInstallations] = useState<readonly SubappInstallation[]>()
  const [workshopOpen, setWorkshopOpen] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const [activeId, setActiveId] = useState<string>()
  const [uninstallingId, setUninstallingId] = useState<string>()
  const [diagnostics, setDiagnostics] = useState<readonly SubappDiagnosticEvent[]>()
  const [jobs, setJobs] = useState<readonly SubappJobSummary[]>()
  const [clearingJobsId, setClearingJobsId] = useState<string>()
  const [jobNotice, setJobNotice] = useState<string>()
  const [canRotateSigning, setCanRotateSigning] = useState(false)
  const [rotatingSigning, setRotatingSigning] = useState(false)
  const [signingNotice, setSigningNotice] = useState<string>()
  const [installCandidateId, setInstallCandidateId] = useState(candidateRef.current)

  const refresh = useCallback((): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined) { onError("主窗口 Subapp Bridge 不可用。"); return }
    const generation = ++refreshGeneration.current
    void bridge.listInstallations().then(items => {
      if (generation === refreshGeneration.current) setInstallations(items)
    }).catch(error => {
      if (generation === refreshGeneration.current) onError(error instanceof Error ? error.message : "无法读取子应用列表。")
    })
  }, [onError])

  useEffect(() => () => {
    uiGeneration.current += 1
    refreshGeneration.current += 1
    // renderer 重载时不能留下无法被新界面识别的原生视图。
    void window.pi?.subapps.closeActiveUi().catch(() => {})
  }, [])
  useEffect(() => window.pi?.subapps.onInstallCandidate(candidateId => {
    uiGeneration.current += 1
    setActiveId(undefined)
    candidateRef.current = candidateId
    setInstallCandidateId(candidateId)
  }), [])
  useEffect(() => window.pi?.subapps.onUiClosed(id => setActiveId(current => current === id ? undefined : current)), [])
  useEffect(() => {
    if (hostLoaded) refresh()
  }, [hostLoaded, refresh])
  useEffect(() => {
    if (!hostLoaded) return
    let active = true
    void window.pi?.subapps.canRotateLocalSigning().then(value => { if (active) setCanRotateSigning(value) })
      .catch(error => { if (active) onError(error instanceof Error ? error.message : "无法读取签名密钥状态。") })
    return () => { active = false }
  }, [hostLoaded, onError])

  const closeActive = (): void => {
    uiGeneration.current += 1
    void window.pi?.subapps.closeActiveUi().catch(error => onError(error instanceof Error ? error.message : "无法关闭子应用。"))
    setActiveId(undefined)
  }
  const returnToConversation = (): void => { closeActive(); setWorkshopOpen(false) }
  const openWorkshop = (): void => { closeActive(); setWorkshopOpen(true); setExpanded(true); refresh() }
  const openApp = (installation: SubappInstallation): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined) { onError("主窗口 Subapp Bridge 不可用。"); return }
    if (installation.state !== "ready" && installation.state !== "disabled" && installation.state !== "failed") {
      onError(`应用 ${installation.packageId} 当前不可打开（${installation.state}）。`)
      return
    }
    const generation = ++uiGeneration.current
    void (async () => {
      if (installation.state !== "ready" && !await bridge.enableInstallation(installation.installationId)) return
      if (generation !== uiGeneration.current) return
      await bridge.openUi(installation.installationId)
      if (generation !== uiGeneration.current) return
      setWorkshopOpen(false)
      setActiveId(installation.installationId)
      refresh()
    })().catch(error => {
      if (generation !== uiGeneration.current) return
      setActiveId(undefined)
      onError(error instanceof Error ? error.message : "无法打开子应用。")
      refresh()
    })
  }
  const closeApp = (id: string): void => {
    uiGeneration.current += 1
    void window.pi?.subapps.closeUi(id).then(() => setActiveId(current => current === id ? undefined : current))
      .catch(error => onError(error instanceof Error ? error.message : "无法关闭子应用。"))
  }
  const reloadApp = (id: string): void => {
    void window.pi?.subapps.reloadUi(id).catch(error => onError(error instanceof Error ? error.message : "无法刷新子应用。"))
  }
  const renameApp = (id: string, name: string): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined) { onError("主窗口 Subapp Bridge 不可用。"); return }
    void bridge.renameInstallation(id, name).then(() => refresh())
      .catch(error => onError(error instanceof Error ? error.message : "无法重命名子应用。"))
  }
  const setAiModel = (id: string, modelId: string | null): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined) { onError("主窗口 Subapp Bridge 不可用。"); return }
    void bridge.setAiModel(id, modelId).then(() => refresh())
      .catch(error => onError(error instanceof Error ? error.message : "无法切换子应用模型。"))
  }
  const uninstallApp = (id: string): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined || uninstallingId !== undefined) return
    setUninstallingId(id)
    void bridge.uninstallInstallation(id).then(removed => {
      if (!removed) return
      setActiveId(current => current === id ? undefined : current)
      setJobs(undefined)
      refresh()
    }).catch(error => { onError(error instanceof Error ? error.message : "无法卸载子应用。"); refresh() })
      .finally(() => setUninstallingId(undefined))
  }
  const loadJobs = (): void => {
    void window.pi?.subapps.listJobs().then(setJobs).catch(error => onError(error instanceof Error ? error.message : "无法读取子应用 Job。"))
  }
  const loadDiagnostics = (): void => {
    void Promise.all([window.pi?.subapps.listDiagnostics("sdk") ?? [], window.pi?.subapps.listDiagnostics("jobs") ?? []])
      .then(parts => setDiagnostics(parts.flat().sort((left, right) => right.at - left.at)))
      .catch(error => onError(error instanceof Error ? error.message : "无法读取子应用审计。"))
  }
  const toggleApp = (installation: SubappInstallation): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined) { onError("主窗口 Subapp Bridge 不可用。"); return }
    const action = (installation.state === "disabled" || installation.state === "failed") ? bridge.enableInstallation(installation.installationId) : bridge.disableInstallation(installation.installationId)
    void action.then(() => {
      if (installation.state !== "disabled" && installation.state !== "failed") setActiveId(current => current === installation.installationId ? undefined : current)
      refresh()
    }).catch(error => { onError(error instanceof Error ? error.message : "无法更新子应用状态。"); refresh() })
  }
  const revokeCapability = (id: string, capability: SubappCapabilityName): void => {
    if (!window.confirm(`撤销 ${capability} 后将停止该子应用。是否继续？`)) return
    void window.pi?.subapps.revokeCapabilities(id, [capability]).then(() => {
      setActiveId(current => current === id ? undefined : current)
      refresh()
    }).catch(error => onError(error instanceof Error ? error.message : "无法撤销权限。"))
  }
  const cancelJob = (id: string): void => {
    if (!window.confirm("取消该后台任务？")) return
    void window.pi?.subapps.cancelJob(id).then(loadJobs).catch(error => onError(error instanceof Error ? error.message : "无法取消子应用 Job。"))
  }
  const clearCompletedJobs = (id: string): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined || clearingJobsId !== undefined || !window.confirm("删除该应用已结束的任务记录？")) return
    setClearingJobsId(id)
    setJobNotice(undefined)
    void bridge.clearCompletedJobs(id).then(count => {
      setJobNotice(`已删除 ${count} 条任务记录；如仍有历史记录，可再次清理。`)
      loadJobs()
    }).catch(error => onError(error instanceof Error ? error.message : "无法清理子应用 Job。"))
      .finally(() => setClearingJobsId(undefined))
  }
  const rotateSigning = (): void => {
    const bridge = window.pi?.subapps
    if (bridge === undefined || rotatingSigning) return
    setRotatingSigning(true)
    setSigningNotice(undefined)
    void bridge.rotateLocalSigning().then(rotated => {
      if (rotated) setSigningNotice("密钥已轮换。已有应用的签名仍可验证。")
    }).catch(error => onError(error instanceof Error ? error.message : "无法轮换签名密钥。"))
      .finally(() => setRotatingSigning(false))
  }
  const closeInstallDialog = (candidateId: string): void => {
    if (candidateRef.current !== candidateId) return
    candidateRef.current = null
    const url = new URL(window.location.href)
    url.searchParams.delete("subappInstall")
    window.history.replaceState({}, "", url)
    setInstallCandidateId(null)
  }

  return { installations, workshopOpen, expanded, setExpanded, activeId, uninstallingId, diagnostics, jobs, clearingJobsId, jobNotice, installCandidateId, canRotateSigning, rotatingSigning, signingNotice, refresh, openWorkshop, returnToConversation, openApp, closeApp, reloadApp, renameApp, setAiModel, uninstallApp, loadJobs, loadDiagnostics, toggleApp, revokeCapability, cancelJob, clearCompletedJobs, closeInstallDialog, rotateSigning }
}
