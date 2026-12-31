import {
  classifyTask,
  classifyTasks,
  loadPredecessorClosure,
  type TaskClassification,
} from "./task-classification.js"
import { cloneTaskHandoff, matchesTaskHandoffFilter } from "./task-handoff.js"
import { cloneTaskLinks } from "./task-links.js"
import { projectWorkerStatusView } from "./worker-status.js"
import { listReadyTaskRecords } from "./task-ready.js"
import { deriveShortTaskId, isShortTaskId, resolveTaskId, ShortTaskIdError } from "./task-short-id.js"
import { matchesTagsFilter } from "./tags.js"
import {
  isReservationActive,
  UNFINISHED_STATUSES,
  type Incident,
  type Task,
} from "./work-model.js"
import { AUDIT_PLANS_CHAIN, type IncidentFilter, type Store } from "../store/types.js"
import { buildSuperviseActiveProjects } from "./supervise-active-projects.js"
import type {
  SuperviseIncidentsView,
  SuperviseIncidentView,
  SuperviseOverview,
  SuperviseTaskFilter,
  SuperviseTaskLookup,
  SuperviseTasksView,
  SuperviseTaskView,
  SuperviseWorkersView,
} from "./supervise-types.js"
export { buildSuperviseActiveProjects } from "./supervise-active-projects.js"
export type {
  SuperviseActiveClaim,
  SuperviseActiveProject,
  SuperviseActiveProjectsView,
  SuperviseActiveSession,
  SuperviseIncidentsView,
  SuperviseIncidentView,
  SuperviseOverview,
  SuperviseTaskFilter,
  SuperviseTaskLookup,
  SuperviseTasksView,
  SuperviseTaskView,
  SuperviseWorkersView,
} from "./supervise-types.js"

/**
 * Supervision read views served under `/supervise/*` (`SRQ-RAT-200`).
 *
 * Exposes full task fields (title, body, status, verification checks, tags, blockers,
 * claim, notes, veto state, delivery metadata), incidents, and projects with active
 * sessions or claims while strictly excluding every developer message text.
 */

/** Project one task into the full supervision view without message texts. */
export function projectSuperviseTask(
  task: Task,
  classification?: TaskClassification,
  nowMs: number = Date.now(),
): SuperviseTaskView {
  const derived =
    classification ??
    (task.blockedBy.length === 0 && !task.conflictsWith?.length
      ? classifyTask(task, new Map([[task.id, task]]), nowMs)
      : undefined)
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    body: task.body,
    status: task.status,
    ...(derived
      ? {
          effectiveStatus: derived.effectiveStatus,
          holdReasons: [...derived.holdReasons],
          isReady: derived.isReady,
        }
      : {}),
    project: task.project,
    ...(task.chain ? { chain: task.chain } : {}),
    ...(task.tags?.length ? { tags: [...task.tags] } : {}),
    blockedBy: [...task.blockedBy],
    ...(task.conflictsWith?.length ? { conflictsWith: [...task.conflictsWith] } : {}),
    verification: task.verification.map((item) => ({ ...item })),
    notes: task.notes.map((note) => ({ ...note })),
    ...(isReservationActive(task.reservation, nowMs) ? { reservation: { ...task.reservation } } : {}),
    ...(task.claim ? { claim: { ...task.claim } } : {}),
    ...(task.batch ? { batch: { ...task.batch } } : {}),
    ...(task.delivery ? { delivery: { ...task.delivery } } : {}),
    ...(task.taskFocus ? { taskFocus: task.taskFocus.map((step) => ({ ...step })) } : {}),
    ...(task.wakeUp ? { wakeUp: { ...task.wakeUp } } : {}),
    ...(task.handoff ? { handoff: cloneTaskHandoff(task.handoff) } : {}),
    ...(task.links?.length ? { links: cloneTaskLinks(task.links) } : {}),
    ...(task.requirements ? { requirements: task.requirements.map((r) => ({ ...r })) } : {}),
    commits: [...task.commits],
    veto: task.veto ? { ...task.veto } : null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.closedAt ? { closedAt: task.closedAt } : {}),
    ...(task.resolution ? { resolution: task.resolution } : {}),
  }
}

/** Project one incident into the supervision view without message texts. */
export function projectSuperviseIncident(incident: Incident): SuperviseIncidentView {
  return {
    id: incident.id,
    title: incident.title,
    severity: incident.severity,
    status: incident.status,
    project: incident.project,
    ...(incident.tags?.length ? { tags: [...incident.tags] } : {}),
    ...(incident.requirements ? { requirements: incident.requirements.map((r) => ({ ...r })) } : {}),
    ...(incident.evidence !== undefined ? { evidence: incident.evidence } : {}),
    ...(incident.rootCause !== undefined ? { rootCause: incident.rootCause } : {}),
    remediationTaskIds: [...incident.remediationTaskIds],
    commits: [...incident.commits],
    createdAt: incident.createdAt,
    updatedAt: incident.updatedAt,
    ...(incident.resolvedAt ? { resolvedAt: incident.resolvedAt } : {}),
  }
}

/**
 * List tasks for supervision, optionally filtered by project, chain, statuses, effective
 * statuses, tags, last update, or readiness.
 *
 * Closed tasks come only when a status or effective status names them and machine-made
 * `audit-plans` tasks only when the chain names them: together they are nearly the whole
 * store, and no supervisor asks for them unnamed.
 */
export async function buildSuperviseTasks(
  store: Store,
  filter: SuperviseTaskFilter = {},
): Promise<SuperviseTasksView> {
  const { readyOnly, effectiveStatuses, handoffTo, host, sessionId, origin, updatedSinceMs, now, ...stored } = filter
  const moment = now ?? new Date()
  const nowMs = moment.getTime()
  const generatedAt = moment.toISOString()
  const callerSession = sessionId?.trim() || undefined
  const effectiveSet = effectiveStatuses && effectiveStatuses.length > 0 ? new Set(effectiveStatuses) : undefined
  const excludeChains = filter.chain === undefined ? [AUDIT_PLANS_CHAIN] : undefined
  const isWanted = (task: Task): boolean =>
    (filter.chain !== undefined || task.chain !== AUDIT_PLANS_CHAIN) &&
    (updatedSinceMs === undefined || Date.parse(task.updatedAt) >= updatedSinceMs) &&
    matchesTaskHandoffFilter(task, { handoffTo, host, readyMode: Boolean(readyOnly) })
  if (readyOnly) {
    const ready = (
      await listReadyTaskRecords(store, {
        ...(filter.project ? { project: filter.project } : {}),
        ...(filter.chain ? { chain: filter.chain } : {}),
        ...(excludeChains ? { excludeChains } : {}),
        ...(filter.tags?.length ? { tags: filter.tags } : {}),
        ...(host ? { host } : {}),
        ...(callerSession ? { sessionId: callerSession } : {}),
        ...(origin ? { origin } : {}),
        ...(now ? { now } : {}),
      })
    ).filter(isWanted)
    const closure = await loadPredecessorClosure(store, ready)
    const classified = classifyTasks(ready, closure, nowMs, { sessionId: callerSession })
    const matched = effectiveSet
      ? ready.filter((task) => effectiveSet.has(classified.get(task.id)!.effectiveStatus))
      : ready
    return {
      generatedAt,
      tasks: matched.map((task) => projectSuperviseTask(task, classified.get(task.id), nowMs)),
    }
  }
  const wantsClosed = effectiveSet?.has("closed") === true
  const baseFilter =
    stored.status || stored.statuses || wantsClosed
      ? stored
      : { ...stored, statuses: UNFINISHED_STATUSES }
  const docs = await store.listTasks({
    ...baseFilter,
    ...(excludeChains ? { excludeChains } : {}),
  })
  const candidates = docs
    .map((doc) => doc.value)
    .filter((task) => matchesTagsFilter(task.tags, filter.tags) && isWanted(task))
  const closure = await loadPredecessorClosure(store, candidates)
  const classified = classifyTasks(candidates, closure, nowMs, { sessionId: callerSession })
  const matched = effectiveSet
    ? candidates.filter((task) => effectiveSet.has(classified.get(task.id)!.effectiveStatus))
    : candidates
  return {
    generatedAt,
    tasks: matched.map((task) => projectSuperviseTask(task, classified.get(task.id), nowMs)),
  }
}

/** Fetch one task by full task ID or short ID (`t-xxxxxx`) for supervision. */
export async function buildSuperviseTask(
  store: Store,
  idOrShortId: string,
  now: Date = new Date(),
  sessionId?: string,
): Promise<SuperviseTaskLookup> {
  const trimmed = idOrShortId.trim()
  if (!trimmed) {
    return { ok: false, kind: "not-found", detail: "Task id is empty." }
  }
  let targetId = trimmed
  if (isShortTaskId(trimmed)) {
    try {
      targetId = await resolveTaskId(store, trimmed)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const kind =
        err instanceof ShortTaskIdError && detail.includes(" names ") ? "ambiguous" : "not-found"
      return { ok: false, kind, detail }
    }
  }
  const stored = await store.getTask(targetId)
  if (!stored) {
    return { ok: false, kind: "not-found", detail: `Task ${trimmed} does not exist.` }
  }
  const nowMs = now.getTime()
  const closure = await loadPredecessorClosure(store, [stored.value])
  const classification = classifyTask(stored.value, closure, nowMs, { sessionId: sessionId?.trim() || undefined })
  return {
    ok: true,
    generatedAt: now.toISOString(),
    task: projectSuperviseTask(stored.value, classification, nowMs),
  }
}

/** List incidents for supervision, optionally filtered by project, status, or tags. */
export async function buildSuperviseIncidents(
  store: Store,
  filter?: IncidentFilter,
  now: Date = new Date(),
): Promise<SuperviseIncidentsView> {
  const docs = await store.listIncidents(filter)
  const incidents = docs
    .map((doc) => doc.value)
    .filter((incident) => matchesTagsFilter(incident.tags, filter?.tags))
    .map(projectSuperviseIncident)
  return { generatedAt: now.toISOString(), incidents }
}

/** List stored external worker statuses with server-computed staleness (`SRQ-RAT-200`, `SRQ-RAT-230`). */
export async function buildSuperviseWorkers(
  store: Store,
  now: Date = new Date(),
): Promise<SuperviseWorkersView> {
  const nowMs = now.getTime()
  const docs = await store.listWorkerStatuses()
  const workers = docs
    .map((doc) => projectWorkerStatusView(doc.value, nowMs))
    .sort((a, b) => a.id.localeCompare(b.id))
  return { generatedAt: now.toISOString(), workers }
}

/** Combined read-only supervision snapshot (tasks, incidents, active projects; zero message text). */
export async function buildSuperviseOverview(
  store: Store,
  now: Date = new Date(),
): Promise<SuperviseOverview> {
  const [tasksView, incidentsView, activeView] = await Promise.all([
    buildSuperviseTasks(store, { now }),
    buildSuperviseIncidents(store, undefined, now),
    buildSuperviseActiveProjects(store, now),
  ])
  return {
    generatedAt: now.toISOString(),
    tasks: tasksView.tasks,
    incidents: incidentsView.incidents,
    activeProjects: activeView.projects,
    unassignedSessions: activeView.unassignedSessions,
  }
}
