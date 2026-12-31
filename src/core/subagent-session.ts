/**
 * Subagent session identification and deterministic conclusion of open unvalidated requests
 * (`SRQ-RAT-227`).
 *
 * A subagent session is strictly identified by a parent or root session id that differs from its
 * own session id (for example Antigravity `rootConversationId !== conversationId` or OpenCode
 * `parentID !== sessionID`). Every mutation is scoped solely to the subagent's own session id,
 * never touching a parent or sibling session's active requests.
 */

import type { PromptEvent } from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { isRequestInProgress, type MessageRecord } from "./model.js"
import type { ChangeRecordFn } from "./no-reply-expiry.js"
import { resolveOpenQuestions } from "./questions.js"
import { recordDecision } from "./request-decisions.js"
import { REQUEST_SUPERSEDED } from "./states.js"

/** Terminal completion tool names invoked by workflow subagents when returning their result. */
export const SUBAGENT_FINISH_TOOLS: ReadonlySet<string> = new Set(["finish"])

/** Lifecycle trigger that concluded an open unvalidated request of a confirmed subagent session. */
export type SubagentConclusionTrigger = "finish-tool" | "session-end"

/** Summary of one unvalidated subagent request concluded automatically (`SRQ-RAT-227`). */
export interface ConcludedSubagentRequest {
  readonly recordId: string
  readonly requestId: string
  readonly session: string
  readonly parentSessionId: string
  readonly trigger: SubagentConclusionTrigger
  readonly reason: string
  readonly at: string
}

/** Whether `tool` is a terminal subagent completion tool (such as Antigravity workflow `finish`). */
export function isSubagentFinishTool(tool: string): boolean {
  return SUBAGENT_FINISH_TOOLS.has(tool.trim())
}

/** Return `candidate` when it is a non-empty string naming a session distinct from `sessionId`. */
export function distinctParentSessionId(candidate: unknown, sessionId: string): string | undefined {
  if (typeof candidate !== "string") return undefined
  const trimmed = candidate.trim()
  if (trimmed.length === 0 || trimmed === sessionId) return undefined
  return trimmed
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** Extract a confirmed distinct parent/root session id from a `PromptEvent`, if any. */
export function parentSessionIdOfPromptEvent(event: PromptEvent): string | undefined {
  const normalized = distinctParentSessionId(event.parentSessionId, event.sessionId)
  if (normalized) return normalized
  if (event.ide === "antigravity") {
    return distinctParentSessionId(event.ideDetails?.rootConversationId, event.sessionId)
  }
  return undefined
}

/** Extract a confirmed distinct parent/root session id from a stored `MessageRecord`, if any. */
export function parentSessionIdOfRecord(record: MessageRecord): string | undefined {
  const fields = asRecord(record.fields)
  const normalized = distinctParentSessionId(fields?.parentSessionId, record.session)
  if (normalized) return normalized
  if (record.ide === "antigravity") {
    const ideDetails = asRecord(fields?.ideDetails)
    return distinctParentSessionId(ideDetails?.rootConversationId, record.session)
  }
  return undefined
}

/** Resolve the confirmed parent session id of `sessionId` from an explicit hint or stored records. */
export function parentSessionIdOfSession(
  records: readonly MessageRecord[],
  sessionId: string,
  hintParentSessionId?: string,
): string | undefined {
  const hinted = distinctParentSessionId(hintParentSessionId, sessionId)
  if (hinted) return hinted
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const found = parentSessionIdOfRecord(records[i]!)
    if (found) return found
  }
  return undefined
}

function subagentConclusionReason(trigger: SubagentConclusionTrigger, parentSessionId: string): string {
  return trigger === "finish-tool"
    ? `subagent finished via finish tool without validation (parent ${parentSessionId})`
    : `subagent session ended without validation (parent ${parentSessionId})`
}

/**
 * Deterministically conclude every remaining open unvalidated request of a confirmed subagent
 * session as `superseded` and drop any open blocking questions on those requests (`SRQ-RAT-227`).
 *
 * Refuses to mutate any session without a confirmed parent session id distinct from `session`,
 * and reads/writes strictly `params.session` so parent and sibling sessions stay untouched.
 */
export async function concludeSubagentOpenRequests(params: {
  readonly store: Store
  readonly changeRecord: ChangeRecordFn
  readonly session: string
  readonly parentSessionId?: string
  readonly trigger: SubagentConclusionTrigger
  readonly nowMs?: number
}): Promise<ConcludedSubagentRequest[]> {
  const records = await params.store.listMessagesBySession(params.session)
  const parentId = parentSessionIdOfSession(records, params.session, params.parentSessionId)
  if (!parentId) return []

  const candidates = records.filter((rec) =>
    rec.requests.some((req) => isRequestInProgress(req) && !req.validation),
  )
  if (candidates.length === 0) return []

  const at = new Date(params.nowMs ?? Date.now()).toISOString()
  const reason = subagentConclusionReason(params.trigger, parentId)
  const concluded: ConcludedSubagentRequest[] = []

  for (const rec of candidates) {
    const batch: ConcludedSubagentRequest[] = []
    await params.changeRecord(rec.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (!isRequestInProgress(req) || req.validation) continue
        resolveOpenQuestions(req, "dropped", at)
        recordDecision(req, {
          request: req.id,
          kind: REQUEST_SUPERSEDED,
          at,
          reason,
        })
        changed = true
        batch.push({
          recordId: fresh.id,
          requestId: req.id,
          session: fresh.session,
          parentSessionId: parentId,
          trigger: params.trigger,
          reason,
          at,
        })
      }
      return changed
    })
    concluded.push(...batch)
  }

  return concluded
}
