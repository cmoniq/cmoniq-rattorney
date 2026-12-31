import type { Store } from "../store/types.js"
import { brokenBodyRule } from "./input-rules.js"
import { applyTagMutation } from "./tags.js"
import {
  appendNote,
  findDecisionNote,
  findDecisionNoteByApprovalId,
  validateTaskNoteInput,
} from "./task-notes.js"
import { applyBatchMarking, readBatchMarking } from "./work-batch.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import {
  ALL_TASK_STATUSES,
  isTerminalStatus,
  type Task,
  type TaskNote,
  type TaskVerificationItem,
  type VerificationStatus,
} from "./work-model.js"
import { checkFence, type WorkOutcome } from "./work-outcome.js"
import { writeTask } from "./work-store.js"

/**
 * Atomic, idempotent application of an approved decision to a single task (`SRQ-RAT-202`,
 * `SRQ-RAT-204`).
 *
 * Enforces the narrow allowlist of decision mutations (status among `backlog`, `open`,
 * `blocked`, `dropped`, `declined`; tags; isolated batch marking on non-vetoed tasks; body;
 * verification checks) and appends a structured `decision` note carrying `(approvalId,
 * contentHash)` in one CAS write.
 */

export const ALLOWED_DECIDE_STATUSES = ["backlog", "open", "blocked", "dropped", "declined"] as const
export type DecideAllowedStatus = (typeof ALLOWED_DECIDE_STATUSES)[number]

const ALLOWED_CHANGE_KEYS = new Set([
  "status",
  "tags",
  "addTags",
  "removeTags",
  "batch",
  "body",
  "verification",
])

const VALID_VERIFICATION_STATUSES = new Set<VerificationStatus>([
  "pending",
  "passed",
  "failed",
  "skipped",
])

export interface ApplyDecisionParams {
  readonly taskId: string
  readonly approvalId: unknown
  readonly contentHash: unknown
  readonly noteText: unknown
  readonly changes?: Record<string, unknown>
  readonly sessionId?: string
  readonly now?: Date
}

export interface DecisionOutcome extends WorkOutcome<Task> {
  readonly alreadyApplied?: boolean
  readonly decisionNote?: TaskNote
  readonly forbidden?: boolean
  readonly before?: Task
}

function parseVerificationList(
  raw: unknown,
  stamp: string,
): { readonly ok: true; readonly items: TaskVerificationItem[] } | { readonly ok: false; readonly detail: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, detail: "Decision verification changes must be an array of checks." }
  }
  const items: TaskVerificationItem[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (typeof entry === "string") {
      const check = entry.trim()
      if (!check) {
        return { ok: false, detail: `Verification check #${i + 1} must be a non-empty string.` }
      }
      items.push({ check, status: "pending", updatedAt: stamp })
      continue
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, detail: `Verification check #${i + 1} must be a string or check object.` }
    }
    const obj = entry as Record<string, unknown>
    if (typeof obj.check !== "string" || obj.check.trim() === "") {
      return { ok: false, detail: `Verification check #${i + 1} requires a non-empty check string.` }
    }
    const status = (obj.status === undefined ? "pending" : obj.status) as VerificationStatus
    if (typeof status !== "string" || !VALID_VERIFICATION_STATUSES.has(status)) {
      return {
        ok: false,
        detail: `Verification check #${i + 1} has invalid status "${String(obj.status)}".`,
      }
    }
    if (obj.comment !== undefined && typeof obj.comment !== "string") {
      return { ok: false, detail: `Verification check #${i + 1} comment must be a string.` }
    }
    items.push({
      check: obj.check.trim(),
      status,
      ...(typeof obj.comment === "string" ? { comment: obj.comment } : {}),
      updatedAt: stamp,
    })
  }
  return { ok: true, items }
}

/** Apply one approved decision idempotently to one named task in a single guarded write. */
export async function applyApprovedDecision(
  store: Store,
  params: ApplyDecisionParams,
): Promise<DecisionOutcome> {
  const noteCheck = validateTaskNoteInput({
    kind: "decision",
    text: params.noteText,
    approvalId: params.approvalId,
    contentHash: params.contentHash,
  })
  if (!noteCheck.ok) {
    return { ok: false, reason: "invalid-target", detail: noteCheck.detail }
  }
  const { approvalId, contentHash, text: noteText } = noteCheck.value

  const changes = params.changes ?? {}
  for (const key of Object.keys(changes)) {
    if (!ALLOWED_CHANGE_KEYS.has(key)) {
      return {
        ok: false,
        forbidden: true,
        reason: "invalid-target",
        detail: `Decision route does not allow changing "${key}".`,
      }
    }
  }

  const stored = await store.getTask(params.taskId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
  }
  const task = stored.value

  // Idempotent replay check before mutating or checking terminal status.
  const existingExact = findDecisionNote(task.notes, approvalId!, contentHash!)
  if (existingExact) {
    return {
      ok: true,
      alreadyApplied: true,
      value: task,
      decisionNote: existingExact,
      before: task,
    }
  }
  const existingOtherHash = findDecisionNoteByApprovalId(task.notes, approvalId!)
  if (existingOtherHash) {
    return {
      ok: false,
      reason: "conflict",
      detail: `Approval ${approvalId} is already recorded on task ${task.id} with a different contentHash.`,
    }
  }

  if (isTerminalStatus(task.status)) {
    return {
      ok: false,
      reason: "closed",
      detail: `Task ${task.id} is already ${task.status} and cannot apply a new decision.`,
    }
  }

  const nowMs = clockMs(params.now)
  const fence = checkFence(task, { sessionId: params.sessionId ?? "decide" }, nowMs)
  if (fence) {
    return { ok: false, reason: "fenced", detail: fence }
  }

  const stamp = nowIso(params.now)
  const next: Task = { ...task }

  if (changes.status !== undefined) {
    if (typeof changes.status !== "string") {
      return { ok: false, reason: "invalid-target", detail: "Decision status must be a string." }
    }
    const status = changes.status.trim()
    if (!(ALL_TASK_STATUSES as readonly string[]).includes(status)) {
      return { ok: false, reason: "invalid-target", detail: `Unknown task status "${status}".` }
    }
    if (!(ALLOWED_DECIDE_STATUSES as readonly string[]).includes(status)) {
      return {
        ok: false,
        forbidden: true,
        reason: "invalid-target",
        detail: `Decision route refuses setting task status to "${status}".`,
      }
    }
    if (status === "dropped" || status === "declined") {
      next.status = status
      next.resolution = status
      next.closedAt = stamp
      delete next.handoff
    } else {
      next.status = status as DecideAllowedStatus
      // The status is the answer to the question that the task was handed over with (SRQ-RAT-210).
      if (next.handoff?.to === "human") delete next.handoff
    }
  }

  if (changes.body !== undefined) {
    if (typeof changes.body !== "string") {
      return { ok: false, reason: "invalid-target", detail: "Decision body must be a string." }
    }
    const brokenBody = brokenBodyRule(changes.body)
    if (brokenBody) return { ok: false, reason: "invalid-target", detail: brokenBody }
    next.body = changes.body
  }

  if (changes.tags !== undefined || changes.addTags !== undefined || changes.removeTags !== undefined) {
    for (const field of ["tags", "addTags", "removeTags"] as const) {
      if (changes[field] !== undefined && !Array.isArray(changes[field])) {
        return { ok: false, reason: "invalid-target", detail: `Decision ${field} must be an array of tag strings.` }
      }
    }
    const tagMutation = applyTagMutation(
      task.tags,
      {
        tags: changes.tags as readonly unknown[] | undefined,
        addTags: changes.addTags as readonly unknown[] | undefined,
        removeTags: changes.removeTags as readonly unknown[] | undefined,
      },
      `Task ${task.id} keeps its tags`,
    )
    if (!tagMutation.ok) return tagMutation.outcome
    if (tagMutation.tags.length > 0) next.tags = tagMutation.tags
    else delete next.tags
  }

  if (changes.batch !== undefined) {
    if (task.veto) {
      return {
        ok: false,
        reason: "vetoed",
        detail: `Task ${task.id} carries a recorded veto and cannot be marked as a batch task.`,
      }
    }
    if (!changes.batch || typeof changes.batch !== "object" || Array.isArray(changes.batch)) {
      return { ok: false, reason: "invalid-target", detail: "Decision batch change must be an object." }
    }
    const rawBatch = changes.batch as Record<string, unknown>
    if (rawBatch.requiresIsolation === false) {
      return {
        ok: false,
        reason: "invalid-target",
        detail: "Every batch mark applied through decide requires isolation (requiresIsolation cannot be false).",
      }
    }
    const read = readBatchMarking(rawBatch.model, rawBatch.roomEstimate, {
      requiresIsolation: rawBatch.requiresIsolation === undefined ? true : rawBatch.requiresIsolation,
    })
    if (!read.ok) {
      return { ok: false, reason: "invalid-target", detail: read.detail }
    }
    next.batch = applyBatchMarking(task.batch, { ...read.marking, requiresIsolation: true })
  }

  if (changes.verification !== undefined) {
    const parsed = parseVerificationList(changes.verification, stamp)
    if (!parsed.ok) {
      return { ok: false, reason: "invalid-target", detail: parsed.detail }
    }
    next.verification = parsed.items
  }

  const decisionNote: TaskNote = {
    at: stamp,
    kind: "decision",
    text: noteText,
    approvalId,
    contentHash,
  }
  next.notes = appendNote(task.notes, decisionNote)
  next.updatedAt = stamp

  const written = await writeTask(store, next, stored.rev, {
    before: task,
    sessionId: params.sessionId ?? "decide",
  })
  return {
    ...written,
    ...(written.ok ? { alreadyApplied: false, decisionNote, before: task } : {}),
  }
}
