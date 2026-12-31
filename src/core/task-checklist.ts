import { verifiedRevision } from "./task-revision.js"
import { landingBlocker } from "./task-landing.js"
import { appendNote, validateTaskNoteInput } from "./task-notes.js"
import type { Store } from "../store/types.js"
import type { ShareLeftReader } from "./quotapus-limits.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import {
  isTerminalStatus,
  statusForResolution,
  type Task,
  type TaskBatch,
  type TaskNote,
  type TaskNoteKind,
  type TaskResolution,
  type TaskVerificationItem,
  type VerificationStatus,
} from "./work-model.js"
import { measuredUse } from "./work-batch.js"
import { checkFence, type WorkOutcome } from "./work-outcome.js"
import { writeTask } from "./work-store.js"
import { findVerificationItem, renameVerificationItem } from "./verification-checklist.js"
import { unfinishedFocusSteps } from "./task-focus.js"
import { findSessionUnvalidatedTaskRequests, formatUnvalidatedTaskCloseRefusal } from "./unvalidated-session-end.js"

/** Full Git commit SHA format (40-char SHA-1 or 64-char SHA-256 lowercase hex). */
const FULL_COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** The parameters of a check of the "done when" list: which item, and what it says now. */
export interface UpdateVerificationParams {
  revision?: string
  /** Accept an explicit full commit SHA without requiring a local git checkout (`SRQ-RAT-203`). */
  trustExplicitRevision?: boolean
  taskId: string
  index?: number
  check?: string
  status: VerificationStatus
  comment?: string
  sessionId?: string
  attempt?: number
  force?: boolean
  now?: Date
}

/** The parameters of a rename of a check: which item, and its new name. */
export interface RenameVerificationParams {
  taskId: string
  index?: number
  check?: string
  newCheck: string
  sessionId?: string
  attempt?: number
  force?: boolean
  now?: Date
}

/** The parameters of a note: the task, the text, and the kind of the note. */
export interface AddTaskNoteParams {
  taskId: string
  text: string
  kind?: TaskNoteKind
  approvalId?: string
  contentHash?: string
  now?: Date
}

/** The parameters of a close: the task, the resolution, and the attempt that fences the write. */
export interface CloseTaskParams {
  taskId: string
  resolution?: TaskResolution
  sessionId?: string
  attempt?: number
  force?: boolean
  now?: Date
}

/** The outcome of a close alongside the pre-close task state. */
export interface TaskCloseResult {
  readonly outcome: WorkOutcome<Task>
  readonly before?: Task
}

/**
 * The "done when" checklist of a task and the close that ends it.
 *
 * The checklist is the definition of done: an item is addressed by its index or by its
 * exact text, and the close refuses a task that carries an item which is still open.
 */
export class TaskChecklist {
  constructor(
    private readonly store: Store,
    private readonly shareLeftReader: ShareLeftReader,
  ) {}

  /**
   * Update one item of the "done when" checklist.
   *
   * The item is addressed by its 1-based index or by its exact check text - a checklist
   * has no synthetic ids, so the check text is the stable name of the item.
   */
  async updateItem(params: UpdateVerificationParams): Promise<WorkOutcome<Task>> {
    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
    }
    const task = stored.value
    const fence = checkFence(task, params, nowMs)
    if (fence) return { ok: false, reason: "fenced", detail: fence }

    const lookup = findVerificationItem(
      task.verification,
      { index: params.index, check: params.check },
      task.id,
    )
    if (!lookup.ok) return { ok: false, reason: lookup.reason, detail: lookup.detail }
    const stamp = nowIso(params.now)
    const requiresPinnedRevision = Boolean(
      params.revision !== undefined ||
        (task.delivery && task.delivery.recordedBy === undefined && task.delivery.mergedPr === undefined),
    )
    let revision: string | undefined
    if (params.trustExplicitRevision) {
      if (params.revision !== undefined) {
        if (!FULL_COMMIT_SHA_RE.test(params.revision)) {
          return {
            ok: false,
            reason: "invalid-target",
            detail: "Verification revision must be a full 40- or 64-character lowercase hexadecimal commit SHA.",
          }
        }
        revision = params.status === "passed" ? params.revision : undefined
      } else if (params.status === "passed" && requiresPinnedRevision) {
        return {
          ok: false,
          reason: "invalid-target",
          detail: "Name an explicit full commit SHA revision for this verification check.",
        }
      }
    } else {
      revision = params.status === "passed" ? verifiedRevision(task, params.revision) : undefined
      if (params.status === "passed" && requiresPinnedRevision && !revision) {
        return { ok: false, reason: "invalid-target", detail: "Verify a clean claimed revision or name a full commit on main." }
      }
    }
    const verification = task.verification.map((item, index) =>
      index === lookup.index
        ? ({
            ...item,
            status: params.status,
            revision,
            ...(params.comment !== undefined ? { comment: params.comment } : {}),
            updatedAt: stamp,
          } satisfies TaskVerificationItem)
        : { ...item },
    )

    const next: Task = { ...task, verification, updatedAt: stamp }
    return await writeTask(this.store, next, stored.rev, { before: task, sessionId: params.sessionId })
  }

  /**
   * Rename one item of the "done when" checklist.
   *
   * The text of a check is the name of the item: the rename gives the item a new name
   * and leaves everything else alone - its status, its comment, the notes of the task
   * and its body. A new text that another check of the task already carries is refused:
   * two items with one name cannot be told apart.
   */
  async renameItem(params: RenameVerificationParams): Promise<WorkOutcome<Task>> {
    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
    }
    const task = stored.value
    const fence = checkFence(task, params, nowMs)
    if (fence) return { ok: false, reason: "fenced", detail: fence }

    const stamp = nowIso(params.now)
    const renamed = renameVerificationItem(
      task.verification,
      { index: params.index, check: params.check },
      params.newCheck,
      task.id,
      stamp,
    )
    if (!renamed.ok) return { ok: false, reason: renamed.reason, detail: renamed.detail }

    const next: Task = { ...task, verification: renamed.items, updatedAt: stamp }
    return await writeTask(this.store, next, stored.rev, { before: task, sessionId: params.sessionId })
  }

  /**
   * Append a note to a task - the notes of a task are never rewritten.
   *
   * A note that repeats the last note of the task counts on that note instead of joining it
   * (SRQ-RAT-189).
   */
  async addNote(params: AddTaskNoteParams): Promise<WorkOutcome<Task>> {
    const validated = validateTaskNoteInput({
      text: params.text,
      kind: params.kind,
      approvalId: params.approvalId,
      contentHash: params.contentHash,
    })
    if (!validated.ok) {
      return { ok: false, reason: "invalid-target", detail: validated.detail }
    }
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
    }
    const task = stored.value
    const stamp = nowIso(params.now)
    const note: TaskNote = {
      at: stamp,
      ...(validated.value.kind ? { kind: validated.value.kind } : {}),
      text: validated.value.text,
      ...(validated.value.approvalId ? { approvalId: validated.value.approvalId } : {}),
      ...(validated.value.contentHash ? { contentHash: validated.value.contentHash } : {}),
    }
    const next: Task = {
      ...task,
      notes: appendNote(task.notes, note),
      updatedAt: stamp,
    }
    return await writeTask(this.store, next, stored.rev, { before: task })
  }

  /**
   * Close a task.
   *
   * A task closed as `completed` may not carry a verification item that is still `pending`
   * or that failed - the checklist is the definition of "done". `declined` and `superseded`
   * skip that gate, because the work did not happen rather than having gone wrong.
   */
  async close(params: CloseTaskParams): Promise<TaskCloseResult> {
    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { outcome: { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` } }
    }
    const task = stored.value
    const resolution = params.resolution ?? "completed"
    if (isTerminalStatus(task.status)) {
      // A closed task keeps its resolution - the same closing is idempotent, a different
      // one would rewrite the history of the task.
      if (task.resolution === resolution) return { outcome: { ok: true, value: task }, before: task }
      return {
        outcome: {
          ok: false,
          reason: "closed",
          detail: `Task ${task.id} is already ${task.status} with the resolution ${task.resolution ?? "completed"}.`,
        },
        before: task,
      }
    }

    const fence = checkFence(task, params, nowMs)
    if (fence) return { outcome: { ok: false, reason: "fenced", detail: fence }, before: task }

    if (resolution === "completed" && !params.force) {
      const unfinishedFocus = unfinishedFocusSteps(task.taskFocus)
      if (unfinishedFocus.length > 0) {
        return {
          outcome: {
            ok: false,
            reason: "focus-incomplete",
            detail: `Task ${task.id} cannot be closed as completed while focus steps remain unfinished: ${unfinishedFocus
              .map((step) => `#${step.index} ${step.label} (${step.status})`)
              .join(", ")}.`,
          },
          before: task,
        }
      }
      const blocking = task.verification
        .map((item, index) => ({ index: index + 1, check: item.check, status: item.status }))
        .filter((item) => item.status === "pending" || item.status === "failed")
      if (blocking.length > 0) {
        return {
          outcome: {
            ok: false,
            reason: "verification-incomplete",
            blocking,
            detail: `Task ${task.id} cannot be closed: ${blocking
              .map((item) => `#${item.index} ${item.check} (${item.status})`)
              .join(", ")}.`,
          },
          before: task,
        }
      }
      if (params.sessionId) {
        const unvalidated = await findSessionUnvalidatedTaskRequests(this.store, params.sessionId, task)
        if (unvalidated.length > 0) {
          return {
            outcome: {
              ok: false,
              reason: "unvalidated-request",
              detail: formatUnvalidatedTaskCloseRefusal(task.id, unvalidated),
            },
            before: task,
          }
        }
      }
    }

    if (resolution === "completed") {
      const detail = landingBlocker(task)
      if (detail) return { outcome: { ok: false, reason: "unlanded", detail }, before: task }
    }

    const stamp = nowIso(params.now)
    // The close measures what the batch task used of the week: the share left at the claim
    // minus the share left now.
    let batch: TaskBatch | undefined
    if (task.batch) {
      const atClose = await this.shareLeftReader(task.batch.model)
      const use = measuredUse(task.batch.shareLeftAtClaim, atClose)
      batch = { ...task.batch, shareLeftAtClose: atClose, ...(use ? { measuredUse: use } : {}) }
    }
    const next: Task = {
      ...task,
      status: statusForResolution(resolution),
      resolution,
      ...(batch ? { batch } : {}),
      closedAt: stamp,
      updatedAt: stamp,
    }
    // Closing a task clears any active structured handoff while preserving handoff notes and version history (`SRQ-RAT-210`).
    delete next.handoff
    const outcome = await writeTask(this.store, next, stored.rev, { before: task, sessionId: params.sessionId })
    return { outcome, before: task }
  }
}
