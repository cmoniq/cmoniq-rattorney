import { isRequestInProgress, type MessageRecord } from "./model.js"
import { holdingTasksById, isRecentlyActive } from "./project-maintenance.js"
import type { TaskDelivery } from "./task-delivery.js"
import { listReadyTaskRecords } from "./task-ready.js"
import { deriveShortTaskId, isShortTaskId, resolveTaskId, ShortTaskIdError } from "./task-short-id.js"
import { matchesTagsFilter } from "./tags.js"
import {
  isClaimActive,
  UNFINISHED_STATUSES,
  type Incident,
  type IncidentSeverity,
  type IncidentStatus,
  type RequirementRefs,
  type Task,
  type TaskBatch,
  type TaskClaim,
  type TaskFocusStep,
  type TaskNote,
  type TaskResolution,
  type TaskStatus,
  type TaskVerificationItem,
  type TaskVeto,
} from "./work-model.js"
import type { TaskWakeUp } from "./task-wakeup.js"
import type { IncidentFilter, Store, TaskFilter } from "../store/types.js"

/**
 * Supervision read views served under `/supervise/*` (`SRQ-RAT-200`).
 *
 * Exposes full task fields (title, body, status, verification checks, tags, blockers,
 * claim, notes, veto state, delivery metadata), incidents, and projects with active
 * sessions or claims while strictly excluding every developer message text.
 */

export interface SuperviseTaskView {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly body: string
  readonly status: TaskStatus
  readonly project: string
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly blockedBy: readonly string[]
  readonly verification: readonly TaskVerificationItem[]
  readonly notes: readonly TaskNote[]
  readonly claim?: TaskClaim
  readonly batch?: TaskBatch
  readonly delivery?: TaskDelivery
  readonly taskFocus?: readonly TaskFocusStep[]
  readonly wakeUp?: TaskWakeUp
  readonly requirements?: readonly RequirementRefs[]
  readonly commits: readonly string[]
  readonly veto: TaskVeto | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt?: string
  readonly resolution?: TaskResolution
}

export interface SuperviseIncidentView {
  readonly id: string
  readonly title: string
  readonly severity: IncidentSeverity
  readonly status: IncidentStatus
  readonly project: string
  readonly tags?: readonly string[]
  readonly requirements?: readonly RequirementRefs[]
  readonly evidence?: string
  readonly rootCause?: string
  readonly remediationTaskIds: readonly string[]
  readonly commits: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly resolvedAt?: string
}

export interface SuperviseActiveClaim {
  readonly taskId: string
  readonly shortId: string
  readonly title: string
  readonly sessionId: string
  readonly branch?: string
  readonly claimedAt: string
  readonly leaseExpiresAt: string
  readonly attempt: number
}

export interface SuperviseActiveSession {
  readonly session: string
  readonly branch?: string
  readonly receivedAt: string
  readonly openRequestCount: number
}

export interface SuperviseActiveProject {
  readonly project: string
  readonly activeClaims: readonly SuperviseActiveClaim[]
  readonly activeSessions: readonly SuperviseActiveSession[]
}

export interface SuperviseTasksView {
  readonly generatedAt: string
  readonly tasks: readonly SuperviseTaskView[]
}

export interface SuperviseIncidentsView {
  readonly generatedAt: string
  readonly incidents: readonly SuperviseIncidentView[]
}

export interface SuperviseActiveProjectsView {
  readonly generatedAt: string
  readonly projects: readonly SuperviseActiveProject[]
  /** Sessions at work whose open requests name no project - a reader must not take their silence for an idle project. */
  readonly unassignedSessions: readonly SuperviseActiveSession[]
}

export interface SuperviseOverview {
  readonly generatedAt: string
  readonly tasks: readonly SuperviseTaskView[]
  readonly incidents: readonly SuperviseIncidentView[]
  readonly activeProjects: readonly SuperviseActiveProject[]
  readonly unassignedSessions: readonly SuperviseActiveSession[]
}

export type SuperviseTaskLookup =
  | { readonly ok: true; readonly generatedAt: string; readonly task: SuperviseTaskView }
  | { readonly ok: false; readonly kind: "not-found" | "ambiguous"; readonly detail: string }

/** Project one task into the full supervision view without message texts. */
export function projectSuperviseTask(task: Task): SuperviseTaskView {
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    body: task.body,
    status: task.status,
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

/** The filter of a supervision task listing. */
export interface SuperviseTaskFilter extends TaskFilter {
  readonly readyOnly?: boolean
  /** Only tasks updated at or after this moment (epoch milliseconds). */
  readonly updatedSinceMs?: number
  readonly now?: Date
}

/**
 * List tasks for supervision, optionally filtered by project, chain, statuses, tags, last update, or readiness.
 *
 * Closed tasks come only when a status names them and machine-made `audit-plans` tasks only when the
 * chain names them: together they are nearly the whole store, and no supervisor asks for them unnamed.
 */
export async function buildSuperviseTasks(
  store: Store,
  filter: SuperviseTaskFilter = {},
): Promise<SuperviseTasksView> {
  const { readyOnly, updatedSinceMs, now, ...stored } = filter
  const generatedAt = (now ?? new Date()).toISOString()
  const isWanted = (task: Task): boolean =>
    (filter.chain !== undefined || task.chain !== AUDIT_PLANS_CHAIN) &&
    (updatedSinceMs === undefined || Date.parse(task.updatedAt) >= updatedSinceMs)
  if (readyOnly) {
    const ready = await listReadyTaskRecords(store, {
      ...(filter.project ? { project: filter.project } : {}),
      ...(filter.chain ? { chain: filter.chain } : {}),
      ...(filter.tags?.length ? { tags: filter.tags } : {}),
      ...(now ? { now } : {}),
    })
    return { generatedAt, tasks: ready.filter(isWanted).map(projectSuperviseTask) }
  }
  const docs = await store.listTasks(
    stored.status || stored.statuses ? stored : { ...stored, statuses: UNFINISHED_STATUSES },
  )
  const tasks = docs
    .map((doc) => doc.value)
    .filter((task) => matchesTagsFilter(task.tags, filter.tags) && isWanted(task))
    .map(projectSuperviseTask)
  return { generatedAt, tasks }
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
  return { ok: true, generatedAt: now.toISOString(), task: projectSuperviseTask(stored.value) }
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
