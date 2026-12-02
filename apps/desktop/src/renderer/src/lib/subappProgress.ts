import { EntryKind, messageContentText } from "@pi/shared-types"
import type { SubappInstallation, ViewSnapshot } from "@pi/shared-types"

import type { ToolSlot } from "../docs.ts"

export const subappPhases = ["understanding", "planning", "building", "verifying", "finished"] as const
export type SubappPhase = typeof subappPhases[number]
export type SubappStepStatus = "pending" | "active" | "completed" | "failed" | "waiting"
export type SubappStep = { status: SubappStepStatus; description: string }
export type SubappProgress = {
  anchorId: number
  sourceDirectory: string
  name: string
  steps: Record<SubappPhase, SubappStep>
  current: SubappPhase
  records: { id: number; phase: SubappPhase; description: string; status: string }[]
  packageHash?: string
  candidateId?: string
  lastEventId: number
}

type ObjectValue = Record<string, unknown>
type Call = { name: string; args: ObjectValue; entryId: number }
const object = (value: unknown): ObjectValue | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as ObjectValue : undefined
const str = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined

function sourcePath(value: unknown): string | undefined {
  const source = str(value)?.replaceAll("\\", "/").replace(/^\.\//, "")
  if (source === undefined) return undefined
  const marker = source.lastIndexOf("/subapps/")
  return marker < 0 ? source.replace(/\/+$/, "") : source.slice(marker + 1).replace(/\/+$/, "")
}

function emptyTask(anchorId: number, sourceDirectory: string, name?: string): SubappProgress {
  return {
    anchorId, sourceDirectory, name: name ?? sourceDirectory.split("/").at(-1) ?? "子应用", current: "understanding", lastEventId: anchorId,
    steps: {
      understanding: { status: "pending", description: "" }, planning: { status: "pending", description: "" },
      building: { status: "pending", description: "" }, verifying: { status: "pending", description: "" },
      finished: { status: "pending", description: "" },
    },
    records: [],
  }
}

/** 从已提交的工具调用和结果还原每个会话的创建任务；不推断未上报的阶段。 */
export function subappProgress(snapshot: ViewSnapshot | undefined, tools: readonly ToolSlot[], running: boolean, installations: readonly SubappInstallation[] | undefined, openCandidateId: string | null): { tasks: SubappProgress[]; hiddenEntries: Set<number>; hiddenCalls: Set<string> } {
  const tasks: SubappProgress[] = []
  const hiddenEntries = new Set<number>()
  const hiddenCalls = new Set<string>()
  if (snapshot === undefined) return { tasks, hiddenEntries, hiddenCalls }
  const calls = new Map<string, Call>()
  const latest = new Map<string, SubappProgress>()
  const activeTasks = new Set<SubappProgress>()
  let lastUserId = 0

  for (const entry of snapshot.entries) {
    if (entry.kind === EntryKind.user) lastUserId = entry.id
    for (const raw of entry.model ?? []) {
      const message = object(raw)
      if (message?.["role"] === "assistant" && Array.isArray(message["content"])) {
        for (const rawBlock of message["content"]) {
          const block = object(rawBlock)
          const id = str(block?.["id"])
          const name = str(block?.["name"])
          const args = object(block?.["arguments"])
          if (block?.["type"] === "toolCall" && id !== undefined && name !== undefined && args !== undefined) calls.set(id, { name, args, entryId: entry.id })
        }
      }
      if (entry.kind !== EntryKind.toolResult || message?.["role"] !== "toolResult") continue
      const callId = str(message["toolCallId"])
      const call = callId === undefined ? undefined : calls.get(callId)
      const name = str(message["toolName"]) ?? call?.name
      if (name !== "report_subapp_progress" && name !== "prepare_subapp_install") continue
      const details = object(message["details"])
      const source = sourcePath(details?.["sourceDirectory"] ?? call?.args["sourceDirectory"])
      if (source === undefined) continue
      const failed = message["isError"] === true
      if (name === "report_subapp_progress") {
        const phase = details?.["phase"]
        const status = details?.["status"]
        const description = str(details?.["description"])
        if (failed || (phase !== "understanding" && phase !== "planning" && phase !== "building" && phase !== "verifying") || (status !== "started" && status !== "completed" && status !== "failed") || description === undefined) continue
        let task = latest.get(source)
        if (task === undefined || (phase === "understanding" && status === "started" && task.packageHash !== undefined)) {
          task = emptyTask(entry.id, source, str(details?.["name"]))
          latest.set(source, task)
          tasks.push(task)
        }
        task.name = str(details?.["name"]) ?? task.name
        for (const oldPhase of subappPhases) {
          if (oldPhase !== phase && task.steps[oldPhase].status === "active") task.steps[oldPhase].status = "waiting"
        }
        task.current = phase
        task.lastEventId = entry.id
        task.steps[phase] = { status: status === "started" ? "active" : status === "completed" ? "completed" : "failed", description }
        task.records.push({ id: entry.id, phase, status, description })
      } else {
        let task = latest.get(source)
        if (task === undefined) {
          task = emptyTask(entry.id, source, str(details?.["name"]))
          latest.set(source, task)
          tasks.push(task)
        }
        task.lastEventId = entry.id
        if (failed) {
          const description = messageContentText(message) || "构建安装包失败。"
          task.current = "verifying"
          task.steps.verifying = { status: "failed", description }
          task.records.push({ id: entry.id, phase: "verifying", status: "failed", description })
        } else if (str(details?.["packageHash"]) !== undefined) {
          task.name = str(details?.["name"]) ?? task.name
          if (task.steps.verifying.status === "failed") task.steps.verifying = { status: "waiting", description: "安装包已重新生成；验证记录见下方详情。" }
          task.packageHash = str(details?.["packageHash"])
          task.candidateId = str(details?.["candidateId"])
          task.current = "finished"
          task.steps.finished = { status: "waiting", description: "安装包已生成。" }
          task.records.push({ id: entry.id, phase: "finished", status: "completed", description: "安装包已生成。" })
        } else continue
      }
      hiddenEntries.add(entry.id)
      if (callId !== undefined) hiddenCalls.add(callId)
    }
  }

  for (const slot of tools) {
    if (slot.name !== "prepare_subapp_install" || slot.status === "done") continue
    const call = calls.get(slot.callId)
    const source = sourcePath(call?.args["sourceDirectory"])
    if (source === undefined || call === undefined) continue
    let task = latest.get(source)
    if (task === undefined) {
      task = emptyTask(call.entryId, source)
      latest.set(source, task)
      tasks.push(task)
    }
    task.current = "verifying"
    task.steps.verifying = { status: "active", description: "正在构建安装包并检查应用。" }
    activeTasks.add(task)
    hiddenCalls.add(slot.callId)
  }

  for (const task of tasks) {
    const installation = installations?.find(item => item.packageHash === task.packageHash && task.packageHash !== undefined)
    if (installation !== undefined) {
      if (installation.state === "failed") task.steps.finished = { status: "failed", description: "应用已安装，但启动失败。" }
      else if (["installed", "starting", "ready", "disabled", "upgrading"].includes(installation.state)) task.steps.finished = { status: "completed", description: installation.state === "starting" ? "应用已安装，正在启动。" : "应用已安装。" }
    } else if (task.packageHash !== undefined) {
      task.steps.finished = { status: "waiting", description: task.candidateId === openCandidateId ? "安装包已生成，等待确认安装。" : "安装包已生成，应用尚未安装。" }
    }
    for (const phase of subappPhases) {
      const step = task.steps[phase]
      if (step.status === "active" && (!running || (!activeTasks.has(task) && task.lastEventId < lastUserId) || latest.get(task.sourceDirectory) !== task)) step.status = "waiting"
    }
  }
  return { tasks, hiddenEntries, hiddenCalls }
}
