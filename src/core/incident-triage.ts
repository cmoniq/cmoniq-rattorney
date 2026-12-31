import type { Store } from "../store/types.js"
import { OPEN_REMEDIATION_TASK_STATUSES } from "./incident-open-tasks.js"
import {
  classifyTasks,
  isClosedTaskStatus,
  isEffectiveTaskStatus,
  loadPredecessorClosure,
  type EffectiveTaskStatus,
} from "./task-classification.js"
import { deriveShortTaskId, isShortTaskId, shortTaskHash } from "./task-short-id.js"
import { isTerminalStatus, type Incident, type Task, type TaskStatus } from "./work-model.js"
import { summarizeIncident, type IncidentSummary } from "./work-summary.js"

/** Age threshold (168 hours = 7 days) for flagging unfinished incidents with zero linked tasks (`SRQ-RAT-219`). */
export const STALE_INCIDENT_WITHOUT_TASKS_MS = 168 * 60 * 60_000

/** Deterministic advisory triage signal emitted on an incident (`SRQ-RAT-219`). */
export type IncidentTriageSignal =
  | "all-remediation-tasks-closed"
  | "remediation-task-missing"
  | "no-remediation-tasks-stale"
  | "mitigated-without-root-cause"
  | "resolved-with-open-remediation-tasks"
  | "task-lookup-unavailable"

/** Correlated status of one remediation task linked to an incident. */
export interface IncidentTriageTaskRef {
  readonly id: string
  readonly shortId: string
  readonly status?: TaskStatus
  readonly effectiveStatus?: EffectiveTaskStatus
  readonly missing: boolean
}

/** Read-only triage correlation attached to an incident summary (`SRQ-RAT-219`). */
export interface IncidentTriageInfo {
  readonly hasRootCause: boolean
  readonly ageMsSinceUpdate: number
  readonly remediationTasks: readonly IncidentTriageTaskRef[]
  readonly triageSignals: readonly IncidentTriageSignal[]
}

/** Incident summary enriched with read-only triage correlation (`SRQ-RAT-219`). */
export interface IncidentTriageSummary extends IncidentSummary {
  readonly triage: IncidentTriageInfo
}

/** Compute pure read-only triage correlation for a single incident against preloaded tasks (`SRQ-RAT-219`). */
export function buildIncidentTriageInfo(input: {
  readonly incident: Incident
  readonly tasksById: ReadonlyMap<string, Task>
  readonly effectiveStatuses?: ReadonlyMap<string, EffectiveTaskStatus>
  readonly nowMs: number
  readonly taskLookupFailed?: boolean
}): IncidentTriageInfo {
  const { incident, tasksById, effectiveStatuses, nowMs, taskLookupFailed = false } = input
  const hasRootCause = Boolean(incident.rootCause && incident.rootCause.trim().length > 0)
  const updatedMs = Date.parse(incident.updatedAt || incident.createdAt)
  const ageMsSinceUpdate = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0

  const remediationTasks: IncidentTriageTaskRef[] = []
  let hasMissing = false
  let hasOpenTask = false
  let allTerminal = incident.remediationTaskIds.length > 0

  for (const rawId of incident.remediationTaskIds) {
    const trimmed = rawId.trim()
    if (!trimmed) continue
    const shortId = isShortTaskId(trimmed) ? trimmed : deriveShortTaskId(trimmed)
    if (taskLookupFailed) {
      remediationTasks.push({ id: trimmed, shortId, missing: false })
      allTerminal = false
      continue
    }
    const task = tasksById.get(trimmed) ?? tasksById.get(shortId)
    if (!task) {
      hasMissing = true
      allTerminal = false
      remediationTasks.push({ id: trimmed, shortId, missing: true })
      continue
    }
    const effectiveStatus: EffectiveTaskStatus =
      effectiveStatuses?.get(task.id) ??
      (isClosedTaskStatus(task.status)
        ? "closed"
        : isEffectiveTaskStatus(task.status)
          ? task.status
          : "open")
    if (!isTerminalStatus(task.status)) allTerminal = false
    if (OPEN_REMEDIATION_TASK_STATUSES.has(task.status)) hasOpenTask = true
    remediationTasks.push({
      id: task.id,
      shortId: deriveShortTaskId(task.id),
      status: task.status,
      effectiveStatus,
      missing: false,
    })
  }

  const triageSignals: IncidentTriageSignal[] = []
  if (taskLookupFailed) {
    triageSignals.push("task-lookup-unavailable")
  } else {
    if (incident.status !== "resolved" && remediationTasks.length > 0 && allTerminal && !hasMissing) {
      triageSignals.push("all-remediation-tasks-closed")
    }
    if (hasMissing) {
      triageSignals.push("remediation-task-missing")
    }
    if (incident.status === "resolved" && hasOpenTask) {
      triageSignals.push("resolved-with-open-remediation-tasks")
    }
  }

  if (
    (incident.status === "open" || incident.status === "investigating") &&
    incident.remediationTaskIds.length === 0 &&
    ageMsSinceUpdate >= STALE_INCIDENT_WITHOUT_TASKS_MS
  ) {
    triageSignals.push("no-remediation-tasks-stale")
  }
  if (incident.status === "mitigated" && !hasRootCause) {
    triageSignals.push("mitigated-without-root-cause")
  }

  return {
    hasRootCause,
    ageMsSinceUpdate,
    remediationTasks,
    triageSignals,
  }
}

async function loadLinkedIncidentTasks(
  store: Store,
  incidents: readonly Incident[],
): Promise<{ readonly tasksById: Map<string, Task>; readonly failed: boolean }> {
  const rawIds = new Set<string>()
  for (const incident of incidents) {
    for (const id of incident.remediationTaskIds) {
      const trimmed = id.trim()
      if (trimmed) rawIds.add(trimmed)
    }
  }
  if (rawIds.size === 0) return { tasksById: new Map(), failed: false }

  try {
    const tasksById = new Map<string, Task>()
    const fullIds: string[] = []
    const shortIds: string[] = []
    for (const id of rawIds) {
      if (isShortTaskId(id)) shortIds.push(id)
      else fullIds.push(id)
    }

    if (shortIds.length > 0) {
      const allIds = store.listTaskIds
        ? await store.listTaskIds()
        : (await store.listTasks()).map((doc) => doc.value.id)
      for (const shortId of shortIds) {
        const hex = shortId.slice(2)
        const matches = allIds.filter((id) => shortTaskHash(id).startsWith(hex))
        if (matches.length === 1) fullIds.push(matches[0]!)
      }
    }

    const uniqueFull = [...new Set(fullIds)]
    if (uniqueFull.length > 0) {
      const docs = await store.listTasks({ ids: uniqueFull })
      for (const doc of docs) {
        tasksById.set(doc.value.id, doc.value)
        tasksById.set(deriveShortTaskId(doc.value.id), doc.value)
      }
    }
    return { tasksById, failed: false }
  } catch {
    return { tasksById: new Map(), failed: true }
  }
}

/** Build opt-in read-only triage summaries for incidents (`rattorney incident list --triage`, `SRQ-RAT-219`). */
export async function buildIncidentTriageSummaries(
  store: Store,
  incidents: readonly Incident[],
  nowMs: number = Date.now(),
): Promise<IncidentTriageSummary[]> {
  const { tasksById, failed } = await loadLinkedIncidentTasks(store, incidents)
  const uniqueTasks = [...new Map([...tasksById.values()].map((t) => [t.id, t])).values()]

  let effectiveStatuses: ReadonlyMap<string, EffectiveTaskStatus> | undefined
  if (!failed && uniqueTasks.length > 0) {
    try {
      const closure = await loadPredecessorClosure(store, uniqueTasks)
      const classified = classifyTasks(uniqueTasks, closure, nowMs)
      effectiveStatuses = new Map([...classified.entries()].map(([id, val]) => [id, val.effectiveStatus]))
    } catch {
      effectiveStatuses = undefined
    }
  }

  return incidents.map((incident) => ({
    ...summarizeIncident(incident),
    triage: buildIncidentTriageInfo({
      incident,
      tasksById,
      effectiveStatuses,
      nowMs,
      taskLookupFailed: failed,
    }),
  }))
}
