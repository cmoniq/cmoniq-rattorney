import { isRequestInProgress, type MessageRecord } from "./model.js"
import { holdingTasksById, isRecentlyActive } from "./project-maintenance.js"
import {
  classifyTask,
  classifyTasks,
  loadPredecessorClosure,
  type TaskClassification,
} from "./task-classification.js"
import { cloneTaskHandoff, matchesTaskHandoffFilter } from "./task-handoff.js"
import { listReadyTaskRecords } from "./task-ready.js"
import { deriveShortTaskId, isShortTaskId, resolveTaskId, ShortTaskIdError } from "./task-short-id.js"
import { matchesTagsFilter } from "./tags.js"
import {
  isClaimActive,
  UNFINISHED_STATUSES,
  type Incident,
  type Task,
} from "./work-model.js"
import type { IncidentFilter, Store } from "../store/types.js"
import type {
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
} from "./supervise-types.js"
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
    (task.blockedBy.length === 0 ? classifyTask(task, new Map([[task.id, task]]), nowMs) : undefined)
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
        }
      : {}),
    project: task.project,
    ...(task.chain ? { chain: task.chain } : {}),
    ...(task.tags?.length ? { tags: [...task.tags] } : {}),
    blockedBy: [...task.blockedBy],
    verification: task.verification.map((item) => ({ ...item })),
    notes: task.notes.map((note) => ({ ...note })),
    ...(task.claim ? { claim: { ...task.claim } } : {}),
    ...(task.batch ? { batch: { ...task.batch } } : {}),
    ...(task.delivery ? { delivery: { ...task.delivery } } : {}),
    ...(task.taskFocus ? { taskFocus: task.taskFocus.map((step) => ({ ...step })) } : {}),
    ...(task.wakeUp ? { wakeUp: { ...task.wakeUp } } : {}),
    ...(task.handoff ? { handoff: cloneTaskHandoff(task.handoff) } : {}),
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

const AUDIT_PLANS_CHAIN = "audit-plans"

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
  const { readyOnly, effectiveStatuses, handoffTo, host, updatedSinceMs, now, ...stored } = filter
  const moment = now ?? new Date()
  const nowMs = moment.getTime()
  const generatedAt = moment.toISOString()
  const effectiveSet = effectiveStatuses && effectiveStatuses.length > 0 ? new Set(effectiveStatuses) : undefined
  const isWanted = (task: Task): boolean =>
    (filter.chain !== undefined || task.chain !== AUDIT_PLANS_CHAIN) &&
    (updatedSinceMs === undefined || Date.parse(task.updatedAt) >= updatedSinceMs) &&
    matchesTaskHandoffFilter(task, { handoffTo, host, readyMode: Boolean(readyOnly) })
  if (readyOnly) {
    const ready = (
      await listReadyTaskRecords(store, {
        ...(filter.project ? { project: filter.project } : {}),
        ...(filter.chain ? { chain: filter.chain } : {}),
        ...(filter.tags?.length ? { tags: filter.tags } : {}),
        ...(host ? { host } : {}),
        ...(now ? { now } : {}),
      })
    ).filter(isWanted)
    const closure = await loadPredecessorClosure(store, ready)
    const classified = classifyTasks(ready, closure, nowMs)
    const matched = effectiveSet
      ? ready.filter((task) => effectiveSet.has(classified.get(task.id)!.effectiveStatus))
      : ready
    return {
      generatedAt,
      tasks: matched.map((task) => projectSuperviseTask(task, classified.get(task.id), nowMs)),
    }
  }
  const wantsClosed = effectiveSet?.has("closed") === true
  const docs = await store.listTasks(
    stored.status || stored.statuses || wantsClosed
      ? stored
      : { ...stored, statuses: UNFINISHED_STATUSES },
  )
  const candidates = docs
    .map((doc) => doc.value)
    .filter((task) => matchesTagsFilter(task.tags, filter.tags) && isWanted(task))
  const closure = await loadPredecessorClosure(store, candidates)
  const classified = classifyTasks(candidates, closure, nowMs)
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
  const classification = classifyTask(stored.value, closure, nowMs)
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

/** Extract only the projects that the open requests of one message name - zero message text. */
function openRequestProjects(
  message: MessageRecord,
  holdingTasks: ReadonlyMap<string, Task>,
): { readonly projects: Set<string>; readonly openCount: number } {
  const projects = new Set<string>()
  let openCount = 0
  for (const request of message.requests ?? []) {
    if (!isRequestInProgress(request)) continue
    openCount += 1
    for (const ref of request.reading?.requirements ?? []) {
      const project = typeof ref.project === "string" ? ref.project.trim() : ""
      if (project) projects.add(project)
    }
    const task = holdingTasks.get(request.reading?.taskId?.trim() ?? "")
    if (task) projects.add(task.project)
  }
  return { projects, openCount }
}

/** Add the open requests of one message to the entry of its session. */
function addSession(sessions: Map<string, SuperviseActiveSession>, message: MessageRecord, openCount: number): void {
  const known = sessions.get(message.session)
  const receivedAt = message.received || message.updatedAt
  const branch = message.branch ?? known?.branch
  sessions.set(message.session, {
    session: message.session,
    ...(branch ? { branch } : {}),
    receivedAt: known && known.receivedAt > receivedAt ? known.receivedAt : receivedAt,
    openRequestCount: (known?.openRequestCount ?? 0) + openCount,
  })
}

function sortedSessions(sessions: Map<string, SuperviseActiveSession>): SuperviseActiveSession[] {
  return [...sessions.values()].sort((a, b) => a.session.localeCompare(b.session))
}

/**
 * List the projects that are worked on, excluding all developer message text (`SRQ-RAT-200`).
 *
 * The rule is the one of the project lock (`activeProjectReasonsOf`): a live claim on an open or
 * ongoing task, or an open request with recent activity. The view also counts the project of a
 * cited requirement, and it lists the sessions at work whose project nothing names.
 */
export async function buildSuperviseActiveProjects(
  store: Store,
  now: Date = new Date(),
): Promise<SuperviseActiveProjectsView> {
  const nowMs = now.getTime()
  const [storedTasks, openMessages] = await Promise.all([
    store.listTasks({ statuses: ["open", "ongoing"] }),
    store.listAllMessages({ openOnly: true }),
  ])
  const tasks = storedTasks.map((doc) => doc.value)
  const byProject = new Map<
    string,
    { claims: SuperviseActiveClaim[]; sessions: Map<string, SuperviseActiveSession> }
  >()
  const unassigned = new Map<string, SuperviseActiveSession>()

  const bucketFor = (project: string) => {
    let entry = byProject.get(project)
    if (!entry) {
      entry = { claims: [], sessions: new Map() }
      byProject.set(project, entry)
    }
    return entry
  }

  for (const task of tasks) {
    if (!task.claim || !isClaimActive(task.claim, nowMs)) continue
    bucketFor(task.project).claims.push({
      taskId: task.id,
      shortId: deriveShortTaskId(task.id),
      title: task.title,
      sessionId: task.claim.sessionId,
      ...(task.claim.branch ? { branch: task.claim.branch } : {}),
      claimedAt: task.claim.claimedAt,
      leaseExpiresAt: task.claim.leaseExpiresAt,
      attempt: task.claim.attempt,
    })
  }

  const holdingTasks = holdingTasksById(tasks)
  for (const message of openMessages) {
    if (!isRecentlyActive(message, nowMs)) continue
    const { projects, openCount } = openRequestProjects(message, holdingTasks)
    if (openCount === 0) continue
    if (projects.size === 0) addSession(unassigned, message, openCount)
    for (const project of projects) addSession(bucketFor(project).sessions, message, openCount)
  }

  const projects: SuperviseActiveProject[] = [...byProject.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, entry]) => ({
      project,
      activeClaims: entry.claims.sort((a, b) => a.taskId.localeCompare(b.taskId)),
      activeSessions: sortedSessions(entry.sessions),
    }))

  return { generatedAt: now.toISOString(), projects, unassignedSessions: sortedSessions(unassigned) }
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
