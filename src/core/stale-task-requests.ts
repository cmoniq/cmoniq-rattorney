/**
 * Stale task-linked open-request handling on task close, release, and handoff, plus read-only
 * reporting for removed session worktrees (`SRQ-RAT-232`).
 *
 * - On task close, release, or handoff, inspects open requests of sessions other than the
 *   calling session linked to the task (via full/short `reading.taskId` or `task.requestIds`).
 * - Uses `ide-adapter` local live-session discovery (`resolveProcessState`, fail-open to
 *   `"unknown"`): provably `not-running` sessions holding no active claim lease are concluded
 *   as `superseded` (`trigger: "task-transition"`), dropping open blocking questions, retaining
 *   `SRQ-RAT-226` request holds unchanged, never mutating or closing any task, and arming a
 *   one-time passive resume notice; `running-busy`, `running-idle`, and `unknown` sessions are
 *   left untouched and surfaced explicitly in `openLinkedRequests`.
 * - On `rattorney worktree clean --apply`, reports any remaining open requests owned by removed
 *   worktree sessions without mutating open requests or tasks.
 */

import {
  inspectLocalLiveSessions,
  type LocalLiveSessionsDeps,
  type LocalLiveSessionsSnapshot,
} from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { isRequestInProgress, type MessageRecord, type RequestEntry } from "./model.js"
import { resolveOpenQuestions } from "./questions.js"
import { mutateMessageRecord } from "./record-mutation.js"
import { recordDecision } from "./request-decisions.js"
import { buildLocalSessionHints, resolveProcessState } from "./request-triage-probes.js"
import { REQUEST_SUPERSEDED } from "./states.js"
import { deriveShortTaskId } from "./task-short-id.js"
import { matchesTaskReference } from "./unvalidated-session-end.js"
import { isClaimActive, type Task, type TaskResolution } from "./work-model.js"

/** Passive decision trigger recorded when a dead session's stale task-linked request is concluded on task transition. */
export const TASK_TRANSITION_TRIGGER = "task-transition" as const

/** Triage command suggested when a linked open request is kept untouched because its session is live or unprobed. */
const STALE_REQUEST_TRIAGE_WAY_OUT = "rattorney request open --triage"

/** Branch prefix identifying a session-owned linked worktree. */
const SESSION_BRANCH_PREFIX = "session/"

/** Task transition that triggered stale task-linked request inspection. */
export type TaskTransitionKind =
  | { readonly kind: "closed"; readonly resolution: TaskResolution }
  | { readonly kind: "released"; readonly hasHandoff: boolean }

/** One stale open request of a confirmed `not-running` session concluded on task transition. */
export interface ConcludedStaleTaskRequest {
  readonly requestId: string
  readonly recordId: string
  readonly session: string
  readonly title?: string
  readonly kind: "superseded"
  readonly reason: string
  readonly trigger: typeof TASK_TRANSITION_TRIGGER
}

/** One open request linked to the transitioned task that was left untouched (live or unknown session state). */
export interface OpenLinkedTaskRequest {
  readonly requestId: string
  readonly recordId: string
  readonly session: string
  readonly title?: string
  readonly processState: "running-busy" | "running-idle" | "unknown"
  readonly state: string
  readonly wayOut: string
}

/** Summary returned alongside a task close, release, or handoff (`SRQ-RAT-232`). */
export interface StaleTaskRequestOutcome {
  readonly concludedStaleRequests: readonly ConcludedStaleTaskRequest[]
  readonly openLinkedRequests: readonly OpenLinkedTaskRequest[]
}

/** Optional injectable live-session probes for deterministic tests and runtime configuration. */
export interface StaleTaskRequestDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly liveDeps?: LocalLiveSessionsDeps
  readonly inspectLiveSessions?: (
    records: readonly MessageRecord[],
  ) => Promise<LocalLiveSessionsSnapshot | undefined>
}

/** One removed worktree passed to read-only open-request reporting during `worktree clean`. */
export interface RemovedWorktreeRef {
  readonly path: string
  readonly branch: string
  readonly sessionId?: string
}

/** Read-only report entry for an open request owned by a session whose worktree was removed. */
export interface RemovedWorktreeOpenRequest {
  readonly requestId: string
  readonly recordId: string
  readonly session: string
  readonly worktreePath: string
  readonly branch: string
  readonly title?: string
  readonly taskId?: string
  readonly state: string
}

function isRequestLinkedToTask(
  req: RequestEntry,
  taskId: string,
  shortId: string,
  linkedIds: ReadonlySet<string>,
): boolean {
  return matchesTaskReference(req.reading?.taskId, taskId, shortId) || linkedIds.has(req.id)
}

function formatTaskTransitionReason(shortId: string, transition: TaskTransitionKind): string {
  if (transition.kind === "closed") {
    return `linked task ${shortId} closed (${transition.resolution})`
  }
  return transition.hasHandoff
    ? `linked task ${shortId} handed off`
    : `linked task ${shortId} released`
}

/**
 * Inspect other sessions' open requests linked to a transitioned task (`close`, `release`, or
 * `handoff`), concluding provably `not-running` sessions' stale requests while leaving live and
 * `unknown` sessions untouched and surfaced (`SRQ-RAT-232`).
 */
export async function handleStaleTaskRequestsOnTransition(params: {
  readonly store: Store
  readonly task: Task
  readonly before?: Task
  readonly transition: TaskTransitionKind
  readonly callerSessionId?: string
  readonly nowMs: number
  readonly deps?: StaleTaskRequestDeps
}): Promise<StaleTaskRequestOutcome> {
  const caller = params.callerSessionId?.trim() || undefined
  const shortId = deriveShortTaskId(params.task.id)
  const linkedIds = new Set<string>([
    ...(params.task.requestIds ?? []),
    ...(params.before?.requestIds ?? []),
  ])

  let openRecords: MessageRecord[]
  try {
    openRecords = await params.store.listAllMessages({ openOnly: true })
  } catch {
    return { concludedStaleRequests: [], openLinkedRequests: [] }
  }

  const matchingRecords = openRecords.filter(
    (rec) =>
      rec.session !== caller &&
      rec.requests.some(
        (req) => isRequestInProgress(req) && isRequestLinkedToTask(req, params.task.id, shortId, linkedIds),
      ),
  )
  if (matchingRecords.length === 0) {
    return { concludedStaleRequests: [], openLinkedRequests: [] }
  }

  let liveSnapshot: LocalLiveSessionsSnapshot | undefined
  try {
    if (params.deps?.inspectLiveSessions) {
      liveSnapshot = await params.deps.inspectLiveSessions(matchingRecords)
    } else {
      const hints = buildLocalSessionHints(matchingRecords)
      if (hints.length > 0) {
        liveSnapshot = await inspectLocalLiveSessions({
          hints,
          deps: {
            ...(params.deps?.env ? { env: params.deps.env } : {}),
            now: () => params.nowMs,
            ...params.deps?.liveDeps,
          },
        })
      }
    }
  } catch {
    liveSnapshot = undefined
  }

  const at = new Date(params.nowMs).toISOString()
  const reason = formatTaskTransitionReason(shortId, params.transition)
  const concludedStaleRequests: ConcludedStaleTaskRequest[] = []
  const openLinkedRequests: OpenLinkedTaskRequest[] = []

  for (const record of matchingRecords) {
    const rawProcessState = resolveProcessState(record, liveSnapshot)
    const holdsLiveClaim = Boolean(
      params.task.claim &&
        params.task.claim.sessionId === record.session &&
        isClaimActive(params.task.claim, params.nowMs),
    )

    if (rawProcessState === "not-running" && !holdsLiveClaim) {
      const batch: ConcludedStaleTaskRequest[] = []
      try {
        await mutateMessageRecord(params.store, record.id, (fresh) => {
          let changed = false
          for (const req of fresh.requests) {
            if (!isRequestInProgress(req)) continue
            if (!isRequestLinkedToTask(req, params.task.id, shortId, linkedIds)) continue
            resolveOpenQuestions(req, "dropped", at)
            recordDecision(req, {
              request: req.id,
              kind: REQUEST_SUPERSEDED,
              at,
              reason,
              trigger: TASK_TRANSITION_TRIGGER,
            })
            changed = true
            batch.push({
              requestId: req.id,
              recordId: fresh.id,
              session: fresh.session,
              ...(req.reading?.title ? { title: req.reading.title } : {}),
              kind: REQUEST_SUPERSEDED,
              reason,
              trigger: TASK_TRANSITION_TRIGGER,
            })
          }
          return changed
        })
        concludedStaleRequests.push(...batch)
      } catch {
        // Fail open: if the local message write fails, surface untouched requests instead of failing the task transition.
        for (const req of record.requests) {
          if (!isRequestInProgress(req) || !isRequestLinkedToTask(req, params.task.id, shortId, linkedIds)) continue
          openLinkedRequests.push({
            requestId: req.id,
            recordId: record.id,
            session: record.session,
            ...(req.reading?.title ? { title: req.reading.title } : {}),
            processState: "unknown",
            state: req.state,
            wayOut: STALE_REQUEST_TRIAGE_WAY_OUT,
          })
        }
      }
      continue
    }

    const surfacedState: "running-busy" | "running-idle" | "unknown" =
      rawProcessState === "running-busy" || rawProcessState === "running-idle"
        ? rawProcessState
        : "unknown"
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      if (!isRequestLinkedToTask(req, params.task.id, shortId, linkedIds)) continue
      openLinkedRequests.push({
        requestId: req.id,
        recordId: record.id,
        session: record.session,
        ...(req.reading?.title ? { title: req.reading.title } : {}),
        processState: surfacedState,
        state: req.state,
        wayOut: STALE_REQUEST_TRIAGE_WAY_OUT,
      })
    }
  }

  return { concludedStaleRequests, openLinkedRequests }
}

/** Extract the owning session identifier from a removed linked worktree's recorded session or branch name. */
export function sessionIdOfRemovedWorktree(ref: RemovedWorktreeRef): string | undefined {
  const explicit = ref.sessionId?.trim()
  if (explicit) return explicit
  if (ref.branch.startsWith(SESSION_BRANCH_PREFIX)) {
    const rest = ref.branch.slice(SESSION_BRANCH_PREFIX.length).trim()
    if (rest) return rest
  }
  return undefined
}

/**
 * Read-only lookup of any remaining open requests owned by sessions whose worktrees were
 * removed during `rattorney worktree clean` (`SRQ-RAT-232`). Never mutates requests or tasks.
 */
export async function findOpenRequestsForRemovedWorktrees(
  store: Store,
  removed: readonly RemovedWorktreeRef[],
): Promise<RemovedWorktreeOpenRequest[]> {
  if (removed.length === 0) return []
  const bySession = new Map<string, RemovedWorktreeRef>()
  for (const entry of removed) {
    const sid = sessionIdOfRemovedWorktree(entry)
    if (sid && !bySession.has(sid)) bySession.set(sid, entry)
  }
  if (bySession.size === 0) return []

  let openRecords: MessageRecord[]
  try {
    openRecords = await store.listAllMessages({ openOnly: true })
  } catch {
    return []
  }

  const out: RemovedWorktreeOpenRequest[] = []
  for (const record of openRecords) {
    const wt = bySession.get(record.session)
    if (!wt) continue
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      out.push({
        requestId: req.id,
        recordId: record.id,
        session: record.session,
        worktreePath: wt.path,
        branch: wt.branch,
        ...(req.reading?.title ? { title: req.reading.title } : {}),
        ...(req.reading?.taskId ? { taskId: req.reading.taskId } : {}),
        state: req.state,
      })
    }
  }
  return out
}
