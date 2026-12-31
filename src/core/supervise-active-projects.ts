import { isRequestInProgress, type MessageRecord } from "./model.js"
import { holdingTasksById, isRecentlyActive } from "./project-maintenance.js"
import { deriveShortTaskId, isShortTaskId, shortTaskHash } from "./task-short-id.js"
import { isClaimActive, type Task } from "./work-model.js"
import type { Store } from "../store/types.js"
import type {
  SuperviseActiveClaim,
  SuperviseActiveProject,
  SuperviseActiveProjectsView,
  SuperviseActiveSession,
} from "./supervise-types.js"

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

function addHoldingTasks(holdingTasks: Map<string, Task>, tasks: readonly Task[]): void {
  for (const task of tasks) {
    if (task.status !== "open" && task.status !== "ongoing") continue
    holdingTasks.set(task.id, task)
    holdingTasks.set(deriveShortTaskId(task.id), task)
  }
}

/** Resolve and load only unclaimed open/ongoing tasks explicitly cited by recently active open requests. */
async function loadReferencedHoldingTasks(
  store: Store,
  recentMessages: readonly MessageRecord[],
  holdingTasks: Map<string, Task>,
): Promise<void> {
  const missingRefs = new Set<string>()
  for (const message of recentMessages) {
    for (const request of message.requests ?? []) {
      if (!isRequestInProgress(request)) continue
      const taskId = request.reading?.taskId?.trim() ?? ""
      if (taskId && !holdingTasks.has(taskId)) missingRefs.add(taskId)
    }
  }
  if (missingRefs.size === 0) return

  const fullIds = new Set<string>()
  const shortIds: string[] = []
  for (const ref of missingRefs) {
    if (isShortTaskId(ref)) shortIds.push(ref)
    else fullIds.add(ref)
  }
  if (shortIds.length > 0) {
    if (store.listTaskIds) {
      const allIds = await store.listTaskIds()
      for (const shortRef of shortIds) {
        const hex = shortRef.slice(2)
        const matches = allIds.filter((id) => shortTaskHash(id).startsWith(hex))
        if (matches.length === 1) fullIds.add(matches[0])
      }
    } else {
      addHoldingTasks(holdingTasks, (await store.listTasks({ statuses: ["open", "ongoing"] })).map((doc) => doc.value))
    }
  }
  if (fullIds.size > 0) {
    addHoldingTasks(holdingTasks, (await store.listTasks({ ids: [...fullIds] })).map((doc) => doc.value))
  }
}

/**
 * List the projects that are worked on, excluding all developer message text (`SRQ-RAT-200`).
 *
 * Fetches only claimed open/ongoing tasks via the partial claim index (`claimedOnly: true`)
 * plus the specific unclaimed tasks cited by recently active open requests, avoiding full
 * scans over thousands of unclaimed `audit-plans` tasks.
 */
export async function buildSuperviseActiveProjects(
  store: Store,
  now: Date = new Date(),
): Promise<SuperviseActiveProjectsView> {
  const nowMs = now.getTime()
  const [storedClaimedTasks, openMessages] = await Promise.all([
    store.listTasks({ statuses: ["open", "ongoing"], claimedOnly: true }),
    store.listAllMessages({ openOnly: true }),
  ])
  const claimedTasks = storedClaimedTasks.map((doc) => doc.value)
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

  for (const task of claimedTasks) {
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

  const holdingTasks = new Map<string, Task>(holdingTasksById(claimedTasks))
  const recentMessages = openMessages.filter((message) => isRecentlyActive(message, nowMs))
  await loadReferencedHoldingTasks(store, recentMessages, holdingTasks)

  for (const message of recentMessages) {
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
