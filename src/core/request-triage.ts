import {
  inspectLocalLiveSessions,
  type LocalLiveSessionsDeps,
  type LocalLiveSessionsSnapshot,
} from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { defaultSessionActivityDir, readSessionIdleMs } from "../worktree/session-activity.js"
import { formatValidationVerdict, isRequestInProgress, type MessageRecord } from "./model.js"
import { expireIdleNoReplyDefaults } from "./no-reply-expiry.js"
import { mutateMessageRecord } from "./record-mutation.js"
import {
  buildLocalSessionHints,
  defaultInspectWorktree,
  defaultLoadTasksById,
  resolveProcessState,
  type RequestTriageProcessState,
  type RequestTriageWorktreeInfo,
  type RequestTriageWorktreeState,
} from "./request-triage-probes.js"
import {
  classifyTasks,
  isClosedTaskStatus,
  isEffectiveTaskStatus,
  loadPredecessorClosure,
  type EffectiveTaskStatus,
} from "./task-classification.js"
import { deriveShortTaskId } from "./task-short-id.js"
import { viewOpenOf, type OpenRequestView } from "./view_engine.js"
import { isClaimActive, isTerminalStatus, type Task, type TaskResolution, type TaskStatus } from "./work-model.js"

export type { RequestTriageProcessState, RequestTriageWorktreeInfo, RequestTriageWorktreeState }

/** Idle threshold (24 hours) after which an open request receives the advisory `idle-over-24h` signal. */
export const REQUEST_STALE_IDLE_MS = 24 * 60 * 60_000

/** Deterministic advisory staleness signal emitted on an open request (`SRQ-RAT-218`). */
export type RequestStaleSignal =
  | "linked-task-closed"
  | "linked-task-reclaimed"
  | "linked-task-handed-off"
  | "continued-in-session"
  | "worktree-missing"
  | "process-not-running"
  | "idle-over-24h"

/** Correlated task state for an open request naming a `taskId`. */
export interface RequestTriageLinkedTask {
  readonly id: string
  readonly shortId: string
  readonly status: TaskStatus
  readonly effectiveStatus: EffectiveTaskStatus
  readonly resolution?: TaskResolution
  readonly closedAt?: string
  readonly claimedByOtherSession: boolean
  readonly handoffAt?: string
  readonly handoffTo?: "agent" | "human"
}

/** Summary of a later request in the same session continuing an open request. */
export interface RequestTriageContinuation {
  readonly id: string
  readonly state: string
  readonly verdict?: "completed" | "judgement needed"
}

/** Read-only triage correlation attached to an open request (`SRQ-RAT-218`). */
export interface RequestTriageInfo {
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly updatedAt: string
  readonly taskId?: string
  readonly incidentId?: string
  readonly continues?: string
  readonly validationVerdict?: "completed" | "judgement needed"
  readonly lastActivityAt: string
  readonly idleMs: number
  readonly processState: RequestTriageProcessState
  readonly worktree: RequestTriageWorktreeInfo
  readonly linkedTask?: RequestTriageLinkedTask
  readonly continuedBy: readonly RequestTriageContinuation[]
  readonly staleSignals: readonly RequestStaleSignal[]
}

/** Open request entry enriched with read-only triage correlation (`SRQ-RAT-218`). */
export interface OpenRequestTriageView extends OpenRequestView {
  readonly triage: RequestTriageInfo
}

/** Optional injectable probes so request triage stays deterministic in tests and fail-open in runtime. */
export interface RequestTriageDeps {
  readonly now?: () => number
  readonly env?: NodeJS.ProcessEnv
  readonly activityDir?: string
  readonly readSessionIdleMs?: (sessionId: string, nowMs: number) => number | undefined
  readonly inspectLiveSessions?: (
    records: readonly MessageRecord[],
  ) => Promise<LocalLiveSessionsSnapshot | undefined>
  readonly inspectWorktree?: (
    record: MessageRecord,
    nowMs: number,
  ) => RequestTriageWorktreeInfo | Promise<RequestTriageWorktreeInfo>
  readonly loadTasksById?: (
    taskIds: readonly string[],
  ) => Promise<ReadonlyMap<string, Task> | undefined>
  readonly loadTaskClosure?: (
    tasks: readonly Task[],
  ) => Promise<ReadonlyMap<string, Task> | undefined>
  readonly liveDeps?: LocalLiveSessionsDeps
}

function collectSameSessionContinuations(
  sessionRecords: readonly MessageRecord[],
): ReadonlyMap<string, RequestTriageContinuation[]> {
  const byParent = new Map<string, RequestTriageContinuation[]>()
  for (const record of sessionRecords) {
    for (const req of record.requests) {
      const parentId = req.continues?.trim()
      if (!parentId) continue
      const list = byParent.get(parentId) ?? []
      list.push({
        id: req.id,
        state: req.state,
        ...(req.validation ? { verdict: formatValidationVerdict(req.validation.verdict) } : {}),
      })
      byParent.set(parentId, list)
    }
  }
  return byParent
}

function isContinuationSettled(cont: RequestTriageContinuation): boolean {
  return cont.state === "accepted" || cont.verdict === "completed"
}

function buildLinkedTaskSummary(
  task: Task,
  effectiveStatus: EffectiveTaskStatus,
  session: string,
  nowMs: number,
): RequestTriageLinkedTask {
  const claimedByOtherSession = Boolean(
    task.claim && task.claim.sessionId !== session && isClaimActive(task.claim, nowMs),
  )
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    status: task.status,
    effectiveStatus,
    ...(task.resolution ? { resolution: task.resolution } : {}),
    ...(task.closedAt ? { closedAt: task.closedAt } : {}),
    claimedByOtherSession,
    ...(task.handoff ? { handoffAt: task.handoff.at, handoffTo: task.handoff.to } : {}),
  }
}

/**
 * Evaluate read-only triage correlation for a set of open message records (`SRQ-RAT-218`).
 *
 * Shared between CLI (`rattorney request open --triage`), MCP (`list_open_requests({ triage: true })`),
 * and `rattorney ui` so every surface derives identical advisory signals without mutating records.
 */
export async function evaluateOpenRequestTriageMap(input: {
  readonly openRecords: readonly MessageRecord[]
  readonly sessionHistories: ReadonlyMap<string, readonly MessageRecord[]>
  readonly store?: Store
  readonly deps?: RequestTriageDeps
}): Promise<ReadonlyMap<string, RequestTriageInfo>> {
  const { openRecords, sessionHistories, store, deps } = input
  const nowMs = (deps?.now ?? Date.now)()
  const activityDir = deps?.activityDir ?? defaultSessionActivityDir(deps?.env)
  const readIdle =
    deps?.readSessionIdleMs ?? ((sessionId: string, ts: number) => readSessionIdleMs(activityDir, sessionId, ts))
  const inspectWorktree = deps?.inspectWorktree ?? defaultInspectWorktree

  const openTaskIds: string[] = []
  for (const record of openRecords) {
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      const taskId = req.reading?.taskId?.trim()
      if (taskId) openTaskIds.push(taskId)
    }
  }

  let liveSnapshot: LocalLiveSessionsSnapshot | undefined
  try {
    liveSnapshot = deps?.inspectLiveSessions
      ? await deps.inspectLiveSessions(openRecords)
      : await inspectLocalLiveSessions({
          hints: buildLocalSessionHints(openRecords),
          deps: { ...(deps?.env ? { env: deps.env } : {}), now: () => nowMs, ...deps?.liveDeps },
        })
  } catch {
    liveSnapshot = undefined
  }

  let tasksById: ReadonlyMap<string, Task> | undefined
  try {
    if (deps?.loadTasksById) tasksById = await deps.loadTasksById(openTaskIds)
    else if (store) tasksById = await defaultLoadTasksById(store, openTaskIds)
  } catch {
    tasksById = undefined
  }

  const requestedTasks = new Map<string, Task>()
  if (tasksById) {
    for (const rawId of openTaskIds) {
      const task = tasksById.get(rawId)
      if (task) requestedTasks.set(task.id, task)
    }
  }
  const uniqueTasks = [...requestedTasks.values()]
  let classifiedTasks = new Map<string, EffectiveTaskStatus>()
  if (uniqueTasks.length > 0) {
    try {
      const closure = deps?.loadTaskClosure
        ? ((await deps.loadTaskClosure(uniqueTasks)) ?? new Map(uniqueTasks.map((t) => [t.id, t])))
        : store
          ? await loadPredecessorClosure(store, uniqueTasks)
          : new Map(uniqueTasks.map((t) => [t.id, t]))
      const classified = classifyTasks(uniqueTasks, closure, nowMs)
      classifiedTasks = new Map([...classified.entries()].map(([id, val]) => [id, val.effectiveStatus]))
    } catch {
      classifiedTasks = new Map()
    }
  }

  const uniqueSessionRecords = new Map<string, MessageRecord>()
  for (const record of openRecords) {
    if (!uniqueSessionRecords.has(record.session)) uniqueSessionRecords.set(record.session, record)
  }
  const worktreeEntries = await Promise.all(
    [...uniqueSessionRecords.entries()].map(async ([session, record]) => {
      try {
        return [session, await inspectWorktree(record, nowMs)] as const
      } catch {
        return [session, { state: "unknown" as const }] as const
      }
    }),
  )
  const worktreeBySession = new Map<string, RequestTriageWorktreeInfo>(worktreeEntries)
  const continuationsBySession = new Map<string, ReadonlyMap<string, RequestTriageContinuation[]>>()
  const result = new Map<string, RequestTriageInfo>()

  for (const record of openRecords) {
    const session = record.session
    if (!continuationsBySession.has(session)) {
      const history = sessionHistories.get(session) ?? [record]
      continuationsBySession.set(session, collectSameSessionContinuations(history))
    }

    const worktree = worktreeBySession.get(session)!
    const processState = resolveProcessState(record, liveSnapshot)
    let activityIdle: number | undefined
    try {
      activityIdle = readIdle(session, nowMs)
    } catch {
      activityIdle = undefined
    }
    const recordUpdatedIso = record.updatedAt || record.received
    const recordUpdatedMs = Date.parse(recordUpdatedIso)
    const activityMs = activityIdle !== undefined ? nowMs - activityIdle : undefined
    const lastActivityMs =
      activityMs !== undefined && Number.isFinite(recordUpdatedMs)
        ? Math.max(activityMs, recordUpdatedMs)
        : activityMs ?? (Number.isFinite(recordUpdatedMs) ? recordUpdatedMs : nowMs)
    const idleMs = Math.max(0, nowMs - lastActivityMs)
    const lastActivityAt = new Date(lastActivityMs).toISOString()

    const sessionContinuations = continuationsBySession.get(session)!
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      const reading = req.reading
      const taskId = reading?.taskId?.trim() || undefined
      const incidentId = reading?.incidentId?.trim() || undefined
      const task = taskId && tasksById ? tasksById.get(taskId) : undefined
      const effectiveStatus: EffectiveTaskStatus | undefined = task
        ? (classifiedTasks.get(task.id) ??
          (isClosedTaskStatus(task.status)
            ? "closed"
            : isEffectiveTaskStatus(task.status)
              ? task.status
              : "open"))
        : undefined
      const linkedTask =
        task && effectiveStatus !== undefined
          ? buildLinkedTaskSummary(task, effectiveStatus, session, nowMs)
          : undefined
      const continuedBy = sessionContinuations.get(req.id) ?? []

      const staleSignals: RequestStaleSignal[] = []
      if (task) {
        if (isTerminalStatus(task.status)) {
          staleSignals.push("linked-task-closed")
        } else {
          if (task.claim && task.claim.sessionId !== session && isClaimActive(task.claim, nowMs)) {
            staleSignals.push("linked-task-reclaimed")
          }
          const receivedMs = Date.parse(record.received)
          const handoffMs = task.handoff ? Date.parse(task.handoff.at) : Number.NaN
          const sessionHoldsLiveClaim = task.claim?.sessionId === session && isClaimActive(task.claim, nowMs)
          if (
            task.handoff &&
            !sessionHoldsLiveClaim &&
            (task.handoff.fromSession !== session ||
              (Number.isFinite(handoffMs) && Number.isFinite(receivedMs) && handoffMs > receivedMs))
          ) {
            staleSignals.push("linked-task-handed-off")
          }
        }
      }
      if (continuedBy.some(isContinuationSettled)) staleSignals.push("continued-in-session")
      if (worktree.state === "missing") staleSignals.push("worktree-missing")
      if (processState === "not-running") staleSignals.push("process-not-running")
      if (idleMs >= REQUEST_STALE_IDLE_MS) staleSignals.push("idle-over-24h")

      result.set(req.id, {
        ...(record.ide ? { ide: record.ide } : {}),
        ...(record.branch ? { branch: record.branch } : {}),
        ...(record.repo ? { repo: record.repo } : {}),
        updatedAt: recordUpdatedIso,
        ...(taskId ? { taskId } : {}),
        ...(incidentId ? { incidentId } : {}),
        ...(req.continues ? { continues: req.continues } : {}),
        ...(req.validation ? { validationVerdict: formatValidationVerdict(req.validation.verdict) } : {}),
        lastActivityAt,
        idleMs,
        processState,
        worktree,
        ...(linkedTask ? { linkedTask } : {}),
        continuedBy,
        staleSignals,
      })
    }
  }

  return result
}

/** Build the opt-in read-only triage view for open requests (`rattorney request open --triage`, `SRQ-RAT-218`). */
export async function buildOpenRequestTriageViews(
  store: Store,
  session?: string,
  deps?: RequestTriageDeps,
): Promise<OpenRequestTriageView[]> {
  await expireIdleNoReplyDefaults({
    store,
    changeRecord: (recordId, mutate) => mutateMessageRecord(store, recordId, mutate),
    options: {
      ...(session !== undefined ? { session } : {}),
      ...(deps?.now ? { nowMs: deps.now() } : {}),
      ...(deps?.env ? { env: deps.env } : {}),
      ...(deps?.activityDir ? { activityDir: deps.activityDir } : {}),
      ...(deps?.readSessionIdleMs ? { readSessionIdleMs: deps.readSessionIdleMs } : {}),
      ...(deps?.liveDeps ? { liveDeps: deps.liveDeps } : {}),
    },
  })
  const openRecords =
    session !== undefined
      ? await store.listMessagesBySession(session)
      : await store.listAllMessages({ openOnly: true })
  const baseViews = await viewOpenOf(store, session)
  if (baseViews.length === 0) return []

  const sessionHistories = new Map<string, readonly MessageRecord[]>()
  const uniqueSessions = [...new Set(baseViews.map((entry) => entry.session))]
  for (const sid of uniqueSessions) {
    try {
      sessionHistories.set(sid, await store.listMessagesBySession(sid))
    } catch {
      sessionHistories.set(
        sid,
        openRecords.filter((rec) => rec.session === sid),
      )
    }
  }

  const triageMap = await evaluateOpenRequestTriageMap({
    openRecords,
    sessionHistories,
    store,
    deps,
  })

  return baseViews.map((entry) => {
    const triage = triageMap.get(entry.id) ?? {
      updatedAt: entry.received,
      lastActivityAt: entry.received,
      idleMs: 0,
      processState: "unknown" as const,
      worktree: { state: "unknown" as const },
      continuedBy: [],
      staleSignals: [],
    }
    return { ...entry, triage }
  })
}
