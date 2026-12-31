import { cloneTaskDelivery, deliveryRefusal } from "./task-delivery.js"
import { applyTaskHandoffPatch, buildTaskHandoff, validateTaskHandoffInput, type TaskHandoffInput } from "./task-handoff.js"
import { applyTaskLinksPatch } from "./task-links.js"
import { validateWakeUpForStatus, type TaskWakeUp } from "./task-wakeup.js"
import { requirementContextFields, type TaskRequirementContext } from "./requirement-context.js"
import { WORK_SCHEMA_VERSION, applyRequirementContext, isClaimActive, isTerminalStatus, makeTaskId, type RequirementRefs, type Task, type TaskFocusStepInput, type TaskPatch, type TaskStatus, type VerificationStatus } from "./work-model.js"
import type { Store } from "../store/types.js"
import { detectCycle, missingPredecessorDetail, refusedPredecessorChange } from "./work-dependencies.js"
import { linkConflictingTasks, refusedConflictEntries } from "./task-conflict-links.js"
import { applyBatchMarking, type BatchMarking } from "./work-batch.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import { checkFence, type WorkOutcome, type WriteOptions } from "./work-outcome.js"
import { chainRefusal } from "./work-chain.js"
import { applyTagMutation, normalizeTagsInput, tagsRefusal } from "./tags.js"
export { listReadyTaskRecords } from "./task-ready.js"
export {
  setTaskRoomPlan,
  setTaskRoomPlans,
  type RoomPlanBatchEntry,
  type RoomPlanBatchFailure,
  type RoomPlanBatchResult,
} from "./task-room-plan.js"
import { existingTaskDetail, taskIsKnown, writeTask } from "./work-store.js"
import { brokenBodyRule } from "./input-rules.js"
import type { TaskFocusController } from "./task-focus-engine.js"

/**
 * Task creation, field updates, room-plan writes, and readiness queries.
 *
 * Kept separate from the WorkEngine facade so task document validation, predecessor DAG
 * checks, and lease-fenced updates live in one focused module alongside TaskLease,
 * TaskChecklist, TaskFocusController, and work-incident-engine.
 */

export interface CreateTaskInput extends TaskRequirementContext {
  /** The id of the task (default: `task:<date>-<slug of the title>`). */
  id?: string
  title: string
  /** The Reqcoon project the task belongs to. */
  project: string
  body?: string
  status?: TaskStatus
  chain?: string
  /** Optional cross-cutting grouping tags. */
  tags?: readonly unknown[]
  blockedBy?: string[]
  /** Tasks that must not be worked on at the same time as this one, in no order (`SRQ-RAT-223`). */
  conflictsWith?: string[]
  requirements?: RequirementRefs[]
  verification?: Array<{ check: string; status?: VerificationStatus }>
  worktree?: string
  branch?: string
  commits?: string[]
  requestIds?: string[]
  /** The marking of the task as batch work: the model and the room estimate. */
  batch?: BatchMarking
  /** Ordered focus steps required on batch and audit-plans tasks, optional on ordinary tasks. */
  taskFocus?: readonly TaskFocusStepInput[]
  /** Optional wake-up trigger for `backlog` or `blocked` tasks (`SRQ-RAT-196`). */
  wakeUp?: TaskWakeUp
  /** Optional structured handoff for an unfinished task (`SRQ-RAT-210`). */
  handoff?: TaskHandoffInput
  /** Optional session creating the task (recorded as `handoff.fromSession` when handoff is supplied). */
  sessionId?: string
  now?: Date
}

/**
 * Create a task.
 *
 * The id is derived from the moment and the title when the caller does not name one. An id
 * that exists is refused before anything is written: offline, the queued write overwrote it.
 */
export async function createTaskRecord(
  store: Store,
  focus: TaskFocusController,
  input: CreateTaskInput,
): Promise<WorkOutcome<Task>> {
  const now = input.now ?? new Date()
  const id = input.id ?? makeTaskId(now, input.title)
  const chainRefused = chainRefusal<Task>(input.chain, "The task is not created")
  if (chainRefused) return chainRefused
  let tags: string[] | undefined
  if (input.tags !== undefined) {
    const checkedTags = normalizeTagsInput(input.tags, "tags")
    if (!checkedTags.ok) return tagsRefusal<Task>(checkedTags.violations, "The task is not created")
    if (checkedTags.tags.length > 0) tags = checkedTags.tags
  }
  if (input.status !== undefined && isTerminalStatus(input.status)) {
    return { ok: false, reason: "invalid-target", detail: `Task ${id} cannot be created with terminal status ${input.status}.` }
  }
  if (input.status === "ongoing") {
    return { ok: false, reason: "invalid-target", detail: `Task ${id} cannot be created with status ongoing - create it as open and claim it with claim_task / rattorney task claim.` }
  }
  if (await taskIsKnown(store, id)) {
    return { ok: false, reason: "conflict", conflict: true, detail: existingTaskDetail(id) }
  }
  const brokenBody = brokenBodyRule(input.body)
  if (brokenBody) return { ok: false, reason: "invalid-target", detail: brokenBody }
  const focusCheck = focus.resolveForCreate(input)
  if (!focusCheck.ok) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: focusCheck.detail,
      ...(focusCheck.violations ? { violations: [...focusCheck.violations] } : {}),
    }
  }
  const status = input.status ?? "open"
  const wakeUpCheck = input.wakeUp !== undefined ? validateWakeUpForStatus(input.wakeUp, status, id) : undefined
  if (wakeUpCheck && !wakeUpCheck.ok) return { ok: false, reason: "invalid-target", detail: wakeUpCheck.detail }
  const handoffCheck = input.handoff !== undefined ? validateTaskHandoffInput(input.handoff) : undefined
  if (handoffCheck && !handoffCheck.ok) {
    return { ok: false, reason: "invalid-target", detail: handoffCheck.detail, violations: [...handoffCheck.violations] }
  }
  const blockedBy = [...(input.blockedBy ?? [])]
  // The task's own id is no predecessor that is missing: it is the task being created
  // right now, and a task that waits for itself is a cycle - the cycle check names it.
  const missing = await missingPredecessorDetail(
    store,
    blockedBy.filter((predecessor) => predecessor !== id),
  )
  if (missing) return { ok: false, reason: "invalid-target", detail: missing }
  const cycle = await detectCycle(store, id, blockedBy)
  if (cycle) return { ok: false, reason: "blocked", detail: `The dependency cycle ${cycle.join(" -> ")} would close.` }
  const conflictsWith = [...new Set(input.conflictsWith ?? [])]
  const refusedConflicts = await refusedConflictEntries(store, id, conflictsWith)
  if (refusedConflicts) return { ok: false, reason: "invalid-target", detail: refusedConflicts }
  const stamp = now.toISOString()
  const task: Task = {
    id,
    schemaVersion: WORK_SCHEMA_VERSION,
    type: "task",
    title: input.title,
    status,
    project: input.project,
    ...(input.requirements ? { requirements: input.requirements } : {}),
    ...requirementContextFields(input),
    ...(input.chain ? { chain: input.chain } : {}),
    ...(tags ? { tags } : {}),
    blockedBy,
    ...(conflictsWith.length > 0 ? { conflictsWith } : {}),
    verification: (input.verification ?? []).map((item) => ({ check: item.check, status: item.status ?? "pending" })),
    notes: [],
    ...(input.batch ? { batch: applyBatchMarking(undefined, input.batch) } : {}),
    ...(focusCheck.steps ? { taskFocus: focusCheck.steps } : {}),
    ...(wakeUpCheck?.ok ? { wakeUp: wakeUpCheck.value } : {}),
    ...(handoffCheck?.ok ? { handoff: buildTaskHandoff(handoffCheck.value, stamp, input.sessionId) } : {}),
    ...(input.worktree ? { worktree: input.worktree } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    commits: [...(input.commits ?? [])],
    requestIds: [...(input.requestIds ?? [])],
    body: input.body ?? "",
    createdAt: stamp,
    updatedAt: stamp,
  }
  const created = await writeTask(store, task, undefined, { conflictDetail: `Task ${id} already exists.` })
  const linked = await linkConflictingTasks(store, created, [], { stamp, sessionId: input.sessionId })
  const combinedWarning = [focusCheck.warning, linked.warning].filter(Boolean).join(" ") || undefined
  return combinedWarning ? { ...linked, warning: combinedWarning } : linked
}

/**
 * Change the fields of a task.
 *
 * The claim and the checklist are not patchable: they move through `claimTask`,
 * `releaseTask` and `updateVerification`, each with its own guard.
 */
export async function updateTaskRecord(
  store: Store,
  focus: TaskFocusController,
  id: string,
  patch: TaskPatch,
  opts?: WriteOptions,
): Promise<WorkOutcome<Task>> {
  const stored = await store.getTask(id)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${id} does not exist.` }
  }
  const brokenBody = brokenBodyRule(patch.body)
  if (brokenBody) return { ok: false, reason: "invalid-target", detail: brokenBody }
  const task = stored.value
  const nowMs = clockMs(opts?.now)
  const fence = checkFence(task, opts, nowMs)
  if (fence) return { ok: false, reason: "fenced", detail: fence }
  // The caller may name the predecessors it saw: the write is refused when they moved on.
  const refused = refusedPredecessorChange(task, opts?.expectBlockedBy)
  if (refused) return { ok: false, reason: "conflict", detail: refused }

  const next: Task = { ...task }
  if (patch.delivery !== undefined) {
    const problem = deliveryRefusal(task, patch.delivery, opts, nowMs)
    if (problem) return { ok: false, reason: "invalid-target", detail: problem }
    next.delivery = cloneTaskDelivery(patch.delivery)
  }
  if (patch.title !== undefined) next.title = patch.title
  if (patch.status !== undefined) next.status = patch.status
  if (patch.body !== undefined) next.body = patch.body
  if (patch.project !== undefined) {
    const project = patch.project.trim()
    if (!project) return { ok: false, reason: "invalid-target", detail: `Task ${id} keeps its project: the new project is empty.` }
    next.project = project
  }
  if (patch.chain !== undefined) {
    if (patch.chain === null) {
      delete next.chain
    } else {
      const chain = patch.chain.trim()
      if (!chain) {
        return { ok: false, reason: "invalid-target", detail: `Task ${id} keeps its chain: an empty chain is refused - pass null to clear it.` }
      }
      const chainRefused = chainRefusal<Task>(chain, `Task ${id} keeps its chain`)
      if (chainRefused) return chainRefused
      next.chain = chain
    }
  }
  if (patch.tags !== undefined || patch.addTags !== undefined || patch.removeTags !== undefined) {
    const tagMutation = applyTagMutation(
      task.tags,
      { tags: patch.tags, addTags: patch.addTags, removeTags: patch.removeTags },
      `Task ${id} keeps its tags`,
    )
    if (!tagMutation.ok) return tagMutation.outcome
    if (tagMutation.tags.length > 0) next.tags = tagMutation.tags
    else delete next.tags
  }
  if (patch.requirements !== undefined) next.requirements = patch.requirements
  applyRequirementContext(next, patch)
  if (patch.worktree !== undefined) next.worktree = patch.worktree
  if (patch.branch !== undefined) next.branch = patch.branch
  if (patch.commits !== undefined) next.commits = [...patch.commits]
  if (patch.requestIds !== undefined) next.requestIds = [...patch.requestIds]
  if (patch.batch !== undefined) {
    if (patch.batch === null) {
      if (isClaimActive(task.claim, nowMs) && !opts?.force) {
        return {
          ok: false,
          reason: "fenced",
          detail: `Task ${id} is actively claimed by session ${task.claim!.sessionId}; clear its batch mark only after the claim ends.`,
        }
      }
      delete next.batch
    } else {
      if (task.veto) {
        return {
          ok: false,
          reason: "vetoed",
          detail: `Task ${id} carries a recorded veto and cannot be marked as a batch task.`,
        }
      }
      next.batch = applyBatchMarking(task.batch, patch.batch)
    }
  }
  let focusWarning: string | undefined
  if (patch.taskFocus !== undefined) {
    const validated = focus.validateSteps(patch.taskFocus)
    if (!validated.ok) {
      return {
        ok: false,
        reason: "invalid-target",
        detail: validated.detail,
        ...(validated.violations ? { violations: [...validated.violations] } : {}),
      }
    }
    next.taskFocus = validated.steps
    focusWarning = validated.warning
  }
  const stamp = nowIso(opts?.now)
  if (patch.wakeUp !== undefined) {
    if (patch.wakeUp === null) delete next.wakeUp
    else {
      const checked = validateWakeUpForStatus(patch.wakeUp, next.status, id)
      if (!checked.ok) return { ok: false, reason: "invalid-target", detail: checked.detail }
      next.wakeUp = checked.value
    }
  }
  if (patch.handoff !== undefined) {
    const refusedHandoff = applyTaskHandoffPatch(next, patch.handoff, stamp, opts?.sessionId)
    if (refusedHandoff) return refusedHandoff
  }
  if (patch.upsertLinks !== undefined || patch.removeLinkKeys !== undefined) {
    const appliedLinks = applyTaskLinksPatch(
      task.links,
      { upsertLinks: patch.upsertLinks, removeLinkKeys: patch.removeLinkKeys },
      stamp,
    )
    if (!appliedLinks.ok) {
      return {
        ok: false,
        reason: "invalid-target",
        detail: appliedLinks.detail,
        violations: [...appliedLinks.violations],
      }
    }
    if (appliedLinks.links) next.links = appliedLinks.links
    else delete next.links
  }
  if (patch.blockedBy !== undefined) {
    const blockedBy = [...patch.blockedBy]
    const missing = await missingPredecessorDetail(store, blockedBy)
    if (missing) return { ok: false, reason: "invalid-target", detail: missing }
    const cycle = await detectCycle(store, id, blockedBy)
    if (cycle) return { ok: false, reason: "blocked", detail: `The dependency cycle ${cycle.join(" -> ")} would close.` }
    next.blockedBy = blockedBy
  }
  if (patch.conflictsWith !== undefined) {
    const conflictsWith = [...new Set(patch.conflictsWith)]
    const refusedConflicts = await refusedConflictEntries(store, id, conflictsWith)
    if (refusedConflicts) return { ok: false, reason: "invalid-target", detail: refusedConflicts }
    if (conflictsWith.length > 0) next.conflictsWith = conflictsWith
    else delete next.conflictsWith
  }
  if (patch.status !== undefined && isTerminalStatus(patch.status)) {
    return { ok: false, reason: "invalid-target", detail: `Task ${id} is closed through closeTask - it checks the verification checklist.` }
  }
  if (patch.status === "ongoing" && !isClaimActive(task.claim, nowMs)) {
    return { ok: false, reason: "invalid-target", detail: `Task ${id} moves to ongoing through claimTask (claim_task / rattorney task claim ${id}) - setting status to ongoing without an active claim leaves the task unleased.` }
  }
  next.updatedAt = stamp
  const written = await writeTask(store, next, stored.rev, { before: task, sessionId: opts?.sessionId })
  const result =
    patch.conflictsWith === undefined
      ? written
      : await linkConflictingTasks(store, written, task.conflictsWith ?? [], { stamp, sessionId: opts?.sessionId })
  const combinedWarning = [focusWarning, result.warning].filter(Boolean).join(" ") || undefined
  return combinedWarning ? { ...result, warning: combinedWarning } : result
}
