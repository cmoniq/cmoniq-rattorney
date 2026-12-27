import { deliveryRefusal } from "./task-delivery.js"
import { validateWakeUpForStatus, type TaskWakeUp } from "./task-wakeup.js"
import { requirementContextFields, type TaskRequirementContext } from "./requirement-context.js"
import { WORK_SCHEMA_VERSION, applyRequirementContext, isClaimActive, isTaskReady, isTerminalStatus, makeTaskId, type RequirementRefs, type Task, type TaskFocusStepInput, type TaskPatch, type TaskStatus, type VerificationStatus } from "./work-model.js"
import type { Store } from "../store/types.js"
import { detectCycle, missingPredecessorDetail, refusedPredecessorChange } from "./work-dependencies.js"
import { applyBatchMarking, applyRoomPlan, type BatchMarking } from "./work-batch.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import type { RoomPlan } from "./room-plan.js"
import { checkFence, type WorkOutcome, type WriteOptions } from "./work-outcome.js"
import { chainRefusal } from "./work-chain.js"
import { existingTaskDetail, taskIsKnown, writeTask } from "./work-store.js"
import { versionsAfter } from "./task-history.js"
import { reportWrittenRecord } from "../logging/outcome-line.js"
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
  blockedBy?: string[]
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
  if (!focusCheck.ok) return { ok: false, reason: "invalid-target", detail: focusCheck.detail }
  const status = input.status ?? "open"
  const wakeUpCheck = input.wakeUp !== undefined ? validateWakeUpForStatus(input.wakeUp, status, id) : undefined
  if (wakeUpCheck && !wakeUpCheck.ok) return { ok: false, reason: "invalid-target", detail: wakeUpCheck.detail }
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
    blockedBy,
    verification: (input.verification ?? []).map((item) => ({ check: item.check, status: item.status ?? "pending" })),
    notes: [],
    ...(input.batch ? { batch: applyBatchMarking(undefined, input.batch) } : {}),
    ...(focusCheck.steps ? { taskFocus: focusCheck.steps } : {}),
    ...(wakeUpCheck?.ok ? { wakeUp: wakeUpCheck.value } : {}),
    ...(input.worktree ? { worktree: input.worktree } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    commits: [...(input.commits ?? [])],
    requestIds: [...(input.requestIds ?? [])],
    body: input.body ?? "",
    createdAt: stamp,
    updatedAt: stamp,
  }
  return await writeTask(store, task, undefined, { conflictDetail: `Task ${id} already exists.` })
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
    next.delivery = { ...patch.delivery }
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
  if (patch.requirements !== undefined) next.requirements = patch.requirements
  applyRequirementContext(next, patch)
  if (patch.worktree !== undefined) next.worktree = patch.worktree
  if (patch.branch !== undefined) next.branch = patch.branch
  if (patch.commits !== undefined) next.commits = [...patch.commits]
  if (patch.requestIds !== undefined) next.requestIds = [...patch.requestIds]
  if (patch.batch !== undefined) next.batch = applyBatchMarking(task.batch, patch.batch)
  if (patch.taskFocus !== undefined) {
    const validated = focus.validateSteps(patch.taskFocus)
    if (!validated.ok) return { ok: false, reason: "invalid-target", detail: validated.detail }
    next.taskFocus = validated.steps
  }
  if (patch.wakeUp !== undefined) {
    if (patch.wakeUp === null) {
      delete next.wakeUp
    } else {
      const checked = validateWakeUpForStatus(patch.wakeUp, next.status, id)
      if (!checked.ok) return { ok: false, reason: "invalid-target", detail: checked.detail }
      next.wakeUp = checked.value
    }
  }
  if (patch.blockedBy !== undefined) {
    const blockedBy = [...patch.blockedBy]
    const missing = await missingPredecessorDetail(store, blockedBy)
    if (missing) return { ok: false, reason: "invalid-target", detail: missing }
    const cycle = await detectCycle(store, id, blockedBy)
    if (cycle) return { ok: false, reason: "blocked", detail: `The dependency cycle ${cycle.join(" -> ")} would close.` }
    next.blockedBy = blockedBy
  }
  if (patch.status !== undefined && isTerminalStatus(patch.status)) {
    return { ok: false, reason: "invalid-target", detail: `Task ${id} is closed through closeTask - it checks the verification checklist.` }
  }
  if (patch.status === "ongoing" && !isClaimActive(task.claim, nowMs)) {
    return { ok: false, reason: "invalid-target", detail: `Task ${id} moves to ongoing through claimTask (claim_task / rattorney task claim ${id}) - setting status to ongoing without an active claim leaves the task unleased.` }
  }
  next.updatedAt = nowIso(opts?.now)
  return await writeTask(store, next, stored.rev, { before: task, sessionId: opts?.sessionId })
}

/**
 * Write the room plan of a batch task.
 *
 * The plan says in which 5-hour windows the batch task runs. Only quotapus knows that,
 * so the plan is written through its own way and not through the update of a task: a
 * caller that marks a task as batch work never decides when it runs.
 */
export async function setTaskRoomPlan(
  store: Store,
  taskId: string,
  plan: RoomPlan,
  opts?: WriteOptions,
): Promise<WorkOutcome<Task>> {
  const stored = await store.getTask(taskId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${taskId} does not exist.` }
  }
  const task = stored.value
  const nowMs = clockMs(opts?.now)
  const fence = checkFence(task, opts, nowMs)
  if (fence) return { ok: false, reason: "fenced", detail: fence }
  if (!task.batch) {
    // A task that is not batch work has no room: a plan for it would name windows of a
    // subscription it never uses.
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task ${task.id} is not a batch task: it has no room plan.`,
    }
  }
  const next: Task = {
    ...task,
    batch: applyRoomPlan(task.batch, plan),
    updatedAt: nowIso(opts?.now),
  }
  return await writeTask(store, next, stored.rev, { before: task, sessionId: opts?.sessionId })
}

/** One entry of a batched room-plan update. */
export interface RoomPlanBatchEntry {
  readonly id: string
  readonly plan: RoomPlan
}

/** One failed entry of a batched room-plan update. */
export interface RoomPlanBatchFailure {
  readonly id: string
  readonly reason: string
  readonly detail: string
}

/** Outcome of writing room plans for multiple tasks in one batched call. */
export interface RoomPlanBatchResult {
  readonly written: Task[]
  readonly failed: RoomPlanBatchFailure[]
}

/**
 * Write room plans for a batch of tasks with one bulk task fetch and, when the store supports
 * atomic batch writes (such as local SQLite), one write transaction.
 */
export async function setTaskRoomPlans(
  store: Store,
  entries: readonly RoomPlanBatchEntry[],
  opts?: WriteOptions,
): Promise<RoomPlanBatchResult> {
  if (entries.length === 0) return { written: [], failed: [] }
  const uniqueIds = Array.from(new Set(entries.map((entry) => entry.id)))
  const storedDocs = await store.listTasks({ ids: uniqueIds })
  const byId = new Map(storedDocs.map((doc) => [doc.value.id, doc]))
  const nowMs = clockMs(opts?.now)
  const updatedAt = nowIso(opts?.now)

  const candidates: Array<{
    readonly before: Task
    readonly next: Task
    readonly expectedRev: string | undefined
  }> = []
  const failed: RoomPlanBatchFailure[] = []

  for (const entry of entries) {
    const stored = byId.get(entry.id)
    if (!stored) {
      failed.push({ id: entry.id, reason: "not-found", detail: `Task ${entry.id} does not exist.` })
      continue
    }
    const task = stored.value
    const fence = checkFence(task, opts, nowMs)
    if (fence) {
      failed.push({ id: entry.id, reason: "fenced", detail: fence })
      continue
    }
    if (!task.batch) {
      failed.push({
        id: entry.id,
        reason: "invalid-target",
        detail: `Task ${task.id} is not a batch task: it has no room plan.`,
      })
      continue
    }
    const next: Task = {
      ...task,
      batch: applyRoomPlan(task.batch, entry.plan),
      updatedAt,
    }
    candidates.push({ before: task, next, expectedRev: stored.rev })
  }

  const written: Task[] = []
  if (candidates.length === 0) return { written, failed }

  if (store.putTasksIfMatch) {
    const prepared = candidates.map(({ before, next, expectedRev }) => ({
      task: { ...next, versions: versionsAfter(before, next, opts?.sessionId) },
      expectedRev,
    }))
    const outcomes = await store.putTasksIfMatch(prepared)
    for (let i = 0; i < outcomes.length; i += 1) {
      const outcome = outcomes[i]!
      const task = prepared[i]!.task
      if (outcome.ok) {
        reportWrittenRecord(task.id)
        written.push(task)
      } else {
        failed.push({
          id: outcome.id,
          reason: outcome.conflict ? "conflict" : "error",
          detail: outcome.detail ?? `Another writer changed task ${task.id} first.`,
        })
      }
    }
    return { written, failed }
  }

  for (const { before, next, expectedRev } of candidates) {
    const outcome = await writeTask(store, next, expectedRev, { before, sessionId: opts?.sessionId })
    if (outcome.ok && outcome.value) {
      written.push(outcome.value)
    } else {
      failed.push({
        id: next.id,
        reason: outcome.reason ?? "error",
        detail: outcome.detail ?? `Could not write room plan for task ${next.id}.`,
      })
    }
  }
  return { written, failed }
}

/**
 * The tasks that can be worked on right now.
 *
 * A task is ready when it is `open` (or `ongoing` with a lease that ran out), holds no
 * active lease, and every predecessor of its `blockedBy` list is `closed`.
 */
export async function listReadyTaskRecords(
  store: Store,
  filter?: { project?: string; chain?: string; now?: Date; ignoreRoomPlan?: boolean },
): Promise<Task[]> {
  const nowMs = clockMs(filter?.now)
  const activeStatuses: readonly TaskStatus[] = ["open", "ongoing"]
  const fetched = (await store.listTasks({
    statuses: activeStatuses,
    ...(filter?.project ? { project: filter.project } : {}),
    ...(filter?.chain ? { chain: filter.chain } : {}),
  })).map((doc) => doc.value)
  const byId = new Map(fetched.map((doc) => [doc.id, doc]))
  const candidates = fetched.filter((task) => activeStatuses.includes(task.status))
  if (candidates.length === fetched.length) {
    const missing = Array.from(new Set(candidates.flatMap((t) => t.blockedBy).filter((id) => !byId.has(id))))
    if (missing.length > 0) {
      for (const dep of await store.listTasks({ ids: missing })) byId.set(dep.value.id, dep.value)
    }
  }
  return candidates
    .filter((task) => {
      if (filter?.project && task.project !== filter.project) return false
      if (filter?.chain && task.chain !== filter.chain) return false
      return isTaskReady(task, byId, nowMs, { ignoreRoomPlan: filter?.ignoreRoomPlan === true })
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
}
