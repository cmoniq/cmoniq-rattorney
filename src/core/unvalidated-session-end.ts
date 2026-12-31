/**
 * Task-close unvalidated-request guard and permanent session-end fallback for hosts without
 * `sendProgramPrompt` (`SRQ-RAT-228`).
 *
 * - Refuses closing a task as `completed` (without `force`) when the calling session holds an
 *   open, unvalidated request linked to that task via full/short `taskId` or `task.requestIds`.
 * - On permanent `session.end` (excluding Antigravity per-turn `NO_TOOL_CALL` and OpenCode
 *   `session.idle`) for hosts without `sendProgramPrompt`, deterministically concludes remaining
 *   open unvalidated non-question requests of that ended session as `superseded`, enabling a
 *   one-time passive notice if the session later resumes.
 */

import type { AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { hasAwaitingQuestions, isRequestInProgress } from "./model.js"
import type { ChangeRecordFn, ExpiredNoReplyItem } from "./no-reply-expiry.js"
import { recordDecision } from "./request-decisions.js"
import { REQUEST_SUPERSEDED } from "./states.js"
import { deriveShortTaskId } from "./task-short-id.js"
import type { Task } from "./work-model.js"

/** Antigravity terminationReason fired at the end of every conversational turn while the session remains open. */
const ANTIGRAVITY_PER_TURN_STOP = "NO_TOOL_CALL"

/** OpenCode bus reason fired when a live session finishes a turn and returns to idle. */
const OPENCODE_PER_TURN_IDLE = "idle"

/** Passive decision trigger recorded when a session ends permanently with unvalidated open requests. */
export const SESSION_END_UNVALIDATED_TRIGGER = "session-end-unvalidated" as const

/** One open, unvalidated request belonging to the calling session and linked to a closing task. */
export interface OpenUnvalidatedTaskRequest {
  readonly recordId: string
  readonly requestId: string
  readonly title?: string
}

/** Whether a `session.end` event represents permanent session closure (never a per-turn idle/stop). */
export function isPermanentSessionClose(ide: AgenticIde, reason: string | undefined): boolean {
  if (ide === "antigravity" && reason === ANTIGRAVITY_PER_TURN_STOP) return false
  if (ide === "opencode" && reason === OPENCODE_PER_TURN_IDLE) return false
  return true
}

/** Whether a request's recorded `taskId` matches `taskId` by full ID or short `t-xxxxxx` ID. */
export function matchesTaskReference(
  rawTaskId: string | undefined,
  taskId: string,
  shortTaskId: string,
): boolean {
  if (typeof rawTaskId !== "string") return false
  const trimmed = rawTaskId.trim()
  if (trimmed.length === 0) return false
  return trimmed === taskId || trimmed.toLowerCase() === shortTaskId.toLowerCase()
}

/**
 * Find every open, unvalidated request belonging to `sessionId` that is linked to `task`
 * (either via `reading.taskId` matching full or short task ID, or via `task.requestIds`).
 *
 * Strictly scoped to `sessionId`: requests owned by other sessions are never inspected here.
 */
export async function findSessionUnvalidatedTaskRequests(
  store: Store,
  sessionId: string,
  task: Pick<Task, "id" | "requestIds">,
): Promise<OpenUnvalidatedTaskRequest[]> {
  const trimmedSession = sessionId.trim()
  if (!trimmedSession) return []
  const records = await store.listMessagesBySession(trimmedSession)
  const shortId = deriveShortTaskId(task.id)
  const linkedIds = new Set(task.requestIds ?? [])
  const out: OpenUnvalidatedTaskRequest[] = []
  for (const record of records) {
    for (const req of record.requests) {
      if (!isRequestInProgress(req) || req.validation) continue
      const linked =
        matchesTaskReference(req.reading?.taskId, task.id, shortId) || linkedIds.has(req.id)
      if (!linked) continue
      out.push({
        recordId: record.id,
        requestId: req.id,
        ...(req.reading?.title ? { title: req.reading.title } : {}),
      })
    }
  }
  return out
}

/** Build the actionable refusal message naming every open unvalidated task-linked request and way out. */
export function formatUnvalidatedTaskCloseRefusal(
  taskId: string,
  unvalidated: readonly OpenUnvalidatedTaskRequest[],
): string {
  const list = unvalidated
    .map((item) => (item.title ? `${item.requestId} ("${item.title}")` : item.requestId))
    .join(", ")
  const first = unvalidated[0]?.requestId ?? "<request-id>"
  return (
    `Task ${taskId} cannot be closed as completed while this session holds open unvalidated request(s) linked to it: ${list}. ` +
    `Validate with observed evidence first via validate_request (CLI: rattorney request validation --request ${first} --verdict completed --evidence "<observed proof>"), or pass force to override.`
  )
}

/**
 * Deterministically conclude every remaining open unvalidated request of a permanently ended
 * non-subagent session that carries no open blocking question and no armed `no-reply default`,
 * recording `trigger: "session-end-unvalidated"` for one-time passive resume notice (`SRQ-RAT-228`).
 */
export async function concludeUnvalidatedOnSessionEnd(params: {
  readonly store: Store
  readonly changeRecord: ChangeRecordFn
  readonly session: string
  readonly ide: AgenticIde
  readonly reason?: string
  readonly nowMs?: number
}): Promise<ExpiredNoReplyItem[]> {
  if (!isPermanentSessionClose(params.ide, params.reason)) return []
  const records = await params.store.listMessagesBySession(params.session)
  const candidates = records.filter((rec) =>
    rec.requests.some(
      (req) =>
        isRequestInProgress(req) &&
        !req.validation &&
        !hasAwaitingQuestions(req) &&
        !req.noReplyDefault,
    ),
  )
  if (candidates.length === 0) return []

  const at = new Date(params.nowMs ?? Date.now()).toISOString()
  const closeReason = params.reason?.trim() || "unknown"
  const reason = `session ended without validation (ide=${params.ide}, reason=${closeReason})`
  const concluded: ExpiredNoReplyItem[] = []

  for (const rec of candidates) {
    const batch: ExpiredNoReplyItem[] = []
    await params.changeRecord(rec.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (
          !isRequestInProgress(req) ||
          req.validation ||
          hasAwaitingQuestions(req) ||
          req.noReplyDefault
        ) {
          continue
        }
        recordDecision(req, {
          request: req.id,
          kind: REQUEST_SUPERSEDED,
          at,
          reason,
          trigger: SESSION_END_UNVALIDATED_TRIGGER,
        })
        changed = true
        batch.push({
          recordId: fresh.id,
          requestId: req.id,
          session: fresh.session,
          ...(req.reading?.title ? { title: req.reading.title } : {}),
          kind: REQUEST_SUPERSEDED,
          reason,
          trigger: SESSION_END_UNVALIDATED_TRIGGER,
          at,
        })
      }
      return changed
    })
    concluded.push(...batch)
  }

  return concluded
}
