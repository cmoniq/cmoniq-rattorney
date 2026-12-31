import { effectiveStatusOf } from "./filters.js"
import type { LaunchDispatcherInfo } from "./launch-types.js"
import type { LiveSessionGroup } from "./render-request-ticket.js"
import type { TaskOverviewItem, WorkerStatusView } from "./types.js"

const TASKYBARA_SESSION_PATTERN = /^taskybara(?:$|[-_])/i

function compileDispatcherSessionPattern(dispatcher: LaunchDispatcherInfo | undefined): RegExp | undefined {
  if (!dispatcher?.enabled || !dispatcher.sessionPattern?.trim()) return undefined
  try {
    return new RegExp(dispatcher.sessionPattern.trim(), "i")
  } catch {
    return undefined
  }
}

export interface LiveSessionWithTasks {
  readonly session: LiveSessionGroup
  readonly claimedTasks: readonly TaskOverviewItem[]
}

export type ExternalOngoingKind = "worker" | "supervisor" | "expired-lease" | "off-live"

export interface ExternalOngoingTask {
  readonly task: TaskOverviewItem
  readonly kind: ExternalOngoingKind
  readonly label: string
  readonly detail: string
  readonly worker?: WorkerStatusView
}

export interface RunningLiveCorrelation {
  /** Recent (< activeWindowMs) live sessions or live sessions actively claiming an ongoing task, paired with their claimed tasks. */
  readonly liveSessions: readonly LiveSessionWithTasks[]
  /** Claimed ongoing tasks indexed by owning live session id (used to badge Live rows and spotlight cards). */
  readonly tasksBySession: ReadonlyMap<string, readonly TaskOverviewItem[]>
  /** Lookup from task id to its owning Live session when matched locally. */
  readonly sessionByTaskId: ReadonlyMap<string, LiveSessionGroup>
  /** Ongoing tasks whose claiming session is not present in local Live sessions (supervisor, remote host, or expired lease). */
  readonly externalOngoingTasks: readonly ExternalOngoingTask[]
}

/** Whether a session id identifies an autonomous batch or configured external dispatcher runner outside local IDE Live sessions. */
export function isAutonomousSupervisorSession(
  sessionId: string | undefined,
  dispatcher?: LaunchDispatcherInfo,
): boolean {
  if (!sessionId) return false
  const trimmed = sessionId.trim()
  if (TASKYBARA_SESSION_PATTERN.test(trimmed)) return true
  const customPattern = compileDispatcherSessionPattern(dispatcher)
  return customPattern ? customPattern.test(trimmed) : false
}

/** Look up a live session group by exact session id. */
export function findLiveSessionForClaim(
  sessions: readonly LiveSessionGroup[] | undefined,
  sessionId: string | undefined,
): LiveSessionGroup | undefined {
  if (!sessions || !sessionId) return undefined
  return sessions.find((ses) => ses.session === sessionId)
}

function isRecentLiveSession(ses: LiveSessionGroup, nowMs: number, activeWindowMs: number): boolean {
  const ts = Date.parse(ses.updatedAt)
  return Number.isFinite(ts) && nowMs - ts < activeWindowMs
}

function matchWorkerForTask(
  task: TaskOverviewItem,
  workers: readonly WorkerStatusView[] | undefined,
): WorkerStatusView | undefined {
  if (!workers || workers.length === 0) return undefined
  return workers.find((w) => w.activeTaskId === task.id || w.activeTaskId === task.shortId)
}

function classifyExternalOngoing(
  task: TaskOverviewItem,
  dispatcher?: LaunchDispatcherInfo,
  workers?: readonly WorkerStatusView[],
): ExternalOngoingTask {
  const matchedWorker = matchWorkerForTask(task, workers)
  if (matchedWorker) {
    const statusLabel = matchedWorker.stale ? "stale" : matchedWorker.state
    const hostSuffix = matchedWorker.host ? ` @ ${matchedWorker.host}` : ""
    const detail = matchedWorker.summary
      ? matchedWorker.summary
      : `${matchedWorker.label}${hostSuffix} (${statusLabel})`
    return {
      task,
      kind: "worker",
      label: matchedWorker.stale ? `${matchedWorker.label} · Stale` : matchedWorker.label,
      detail,
      worker: matchedWorker,
    }
  }
  const sessionId = task.claim?.sessionId
  if (task.leaseExpired) {
    return {
      task,
      kind: "expired-lease",
      label: "Lease expired",
      detail: sessionId
        ? `No active local Live session · last claim ${sessionId.slice(0, 12)}`
        : "No active local Live session · reclaimable or ready for handoff",
    }
  }
  if (isAutonomousSupervisorSession(sessionId, dispatcher)) {
    const customPattern = compileDispatcherSessionPattern(dispatcher)
    const matchedCustom = Boolean(sessionId && customPattern?.test(sessionId.trim()))
    const runnerLabel = matchedCustom && dispatcher ? dispatcher.label : "Batch runner"
    return {
      task,
      kind: "supervisor",
      label: runnerLabel,
      detail: `Autonomous runner (${sessionId}) · runs outside local IDE Live`,
    }
  }
  if (task.delivery?.host) {
    return {
      task,
      kind: "off-live",
      label: `@ ${task.delivery.host}`,
      detail: "No matching local Live session on this workstation",
    }
  }
  return {
    task,
    kind: "off-live",
    label: "External session",
    detail: sessionId
      ? `Claimed by ${sessionId.slice(0, 12)} · not in local IDE Live`
      : "Ongoing without a local Live session",
  }
}

/**
 * Single source of truth correlating `ongoing` tasks with `Live` sessions (`SRQ-RAT-212`).
 * Links tasks by `claim.sessionId` (falling back to live request `taskId`) so `Overview -> Running now`,
 * `Live`, and the Task Detail Drawer stay 1-to-1 consistent.
 */
export function correlateRunningWithLive(
  tasks: readonly TaskOverviewItem[],
  sessions: readonly LiveSessionGroup[],
  nowMs: number,
  activeWindowMs: number,
  dispatcher?: LaunchDispatcherInfo,
  workers?: readonly WorkerStatusView[],
): RunningLiveCorrelation {
  const ongoingTasks = tasks.filter((item) => effectiveStatusOf(item) === "ongoing")
  const sessionById = new Map<string, LiveSessionGroup>(sessions.map((ses) => [ses.session, ses]))
  const sessionByRequestTaskId = new Map<string, LiveSessionGroup>()
  for (const ses of sessions) {
    for (const req of ses.requests) {
      if (req.taskId && !sessionByRequestTaskId.has(req.taskId)) {
        sessionByRequestTaskId.set(req.taskId, ses)
      }
    }
  }

  const mutableTasksBySession = new Map<string, TaskOverviewItem[]>()
  const sessionByTaskId = new Map<string, LiveSessionGroup>()
  const externalOngoingTasks: ExternalOngoingTask[] = []

  for (const task of ongoingTasks) {
    const matched =
      (task.claim?.sessionId ? sessionById.get(task.claim.sessionId) : undefined) ??
      sessionByRequestTaskId.get(task.id)
    if (matched) {
      sessionByTaskId.set(task.id, matched)
      const bucket = mutableTasksBySession.get(matched.session)
      if (bucket) bucket.push(task)
      else mutableTasksBySession.set(matched.session, [task])
    } else {
      externalOngoingTasks.push(classifyExternalOngoing(task, dispatcher, workers))
    }
  }

  for (const list of mutableTasksBySession.values()) {
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  const liveSessions: LiveSessionWithTasks[] = []
  for (const ses of sessions) {
    const claimed = mutableTasksBySession.get(ses.session) ?? []
    const isWorkingRecent = ses.needsAttentionCount === 0 && isRecentLiveSession(ses, nowMs, activeWindowMs)
    if (claimed.length > 0 || isWorkingRecent) {
      liveSessions.push({ session: ses, claimedTasks: claimed })
    }
  }

  // Prioritize live sessions actively running claimed tasks first, then freshest activity.
  liveSessions.sort((a, b) => {
    const aHas = a.claimedTasks.length > 0 ? 0 : 1
    const bHas = b.claimedTasks.length > 0 ? 0 : 1
    if (aHas !== bHas) return aHas - bHas
    return b.session.updatedAt.localeCompare(a.session.updatedAt)
  })

  // Prioritize active external workers and supervisor / off-live runs above expired leases.
  const externalOrder: Readonly<Record<ExternalOngoingKind, number>> = {
    worker: 0,
    supervisor: 1,
    "off-live": 2,
    "expired-lease": 3,
  }
  externalOngoingTasks.sort(
    (a, b) => externalOrder[a.kind] - externalOrder[b.kind] || b.task.updatedAt.localeCompare(a.task.updatedAt),
  )

  return {
    liveSessions,
    tasksBySession: mutableTasksBySession,
    sessionByTaskId,
    externalOngoingTasks,
  }
}
