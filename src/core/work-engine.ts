import { deliveryRefusal } from "./task-delivery.js"
import { requirementContextFields, type TaskRequirementContext } from "./requirement-context.js"
import {
  WORK_SCHEMA_VERSION,
  isTaskReady,
  isTerminalStatus,
  makeTaskId,
  type Incident,
  type IncidentStatus,
  type RequirementRefs,
  applyRequirementContext,
  type Task,
  type TaskFocusStepInput,
  type TaskPatch,
  type TaskStatus,
  type VerificationStatus,
} from "./work-model.js"
import type { Store } from "../store/types.js"
import { detectCycle, missingPredecessorDetail, refusedPredecessorChange } from "./work-dependencies.js"
import { applyBatchMarking, applyRoomPlan, type BatchMarking } from "./work-batch.js"
import { readQuotapusWeeklyShare, type ShareLeftReader } from "./quotapus-limits.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import type { RoomPlan } from "./room-plan.js"
import { checkFence, type WorkOutcome, type WriteOptions } from "./work-outcome.js"
import { chainRefusal } from "./work-chain.js"
import { existingTaskDetail, taskIsKnown, writeTask } from "./work-store.js"
import { brokenBodyRule } from "./input-rules.js"
import type { WorkEngineFocusOptions } from "./task-focus.js"
import { TaskFocusController, type UpdateFocusStepParams } from "./task-focus-engine.js"
import {
  TaskChecklist,
  type AddTaskNoteParams,
  type CloseTaskParams,
  type RenameVerificationParams,
  type UpdateVerificationParams,
} from "./task-checklist.js"
import { TaskLease, type ClaimParams, type ReleaseParams, type RenewLeaseParams } from "./task-lease.js"
import * as incidents from "./work-incident-engine.js"
import type { CreateIncidentInput, IncidentPatch } from "./work-incident-engine.js"

export type { CreateIncidentInput, IncidentPatch } from "./work-incident-engine.js"
export type { ClaimParams } from "./task-lease.js"
export type { PublishedFocusState, WorkEngineFocusOptions } from "./task-focus.js"
export type { UpdateFocusStepParams } from "./task-focus-engine.js"

/**
 * The work engine: tasks and incidents as first-class objects.
 *
 * A task is a piece of work with a dependency DAG, a lease with a fencing token and a
 * "done when" checklist. An incident is a problem under investigation. Both live in their
 * own CouchDB databases, so every worktree of the repository sees one consistent state.
 *
 * Every write of this engine is guarded twice: by the lease (a writer must hold the claim,
 * with the attempt token that fences a zombie write) and by the storage revision (a write
 * lands only while the document did not move on).
 */

/** Why an operation on a task or an incident was refused, and what a write returns. */
export type { WorkOutcome, WorkRefusal, WriteGuard, WriteOptions } from "./work-outcome.js"
export type { TaskPatch } from "./work-model.js"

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
  now?: Date
}

export class WorkEngine {
  /**
   * The engine of the work.
   *
   * The reader of the share left is taken, not built: a test answers for quotapus, and
   * the claim and the close of a batch task must not break when quotapus stays silent.
   */
  private readonly leases: TaskLease
  private readonly checklist: TaskChecklist
  private readonly focus: TaskFocusController

  constructor(
    private readonly store: Store,
    private readonly shareLeftReader: ShareLeftReader = readQuotapusWeeklyShare,
    focusOptions: WorkEngineFocusOptions = {},
  ) {
    this.leases = new TaskLease(store, shareLeftReader)
    this.checklist = new TaskChecklist(store, shareLeftReader)
    this.focus = new TaskFocusController(store, focusOptions)
  }

  // --- Tasks -----------------------------------------------------------------

  /**
   * Create a task.
   *
   * The id is derived from the moment and the title when the caller does not name one. An id
   * that exists is refused before anything is written: offline, the queued write overwrote it.
   */
  async createTask(input: CreateTaskInput): Promise<WorkOutcome<Task>> {
    const now = input.now ?? new Date()
    const id = input.id ?? makeTaskId(now, input.title)
    const chainRefused = chainRefusal<Task>(input.chain, "The task is not created")
    if (chainRefused) return chainRefused
    if (input.status !== undefined && isTerminalStatus(input.status)) {
      return {
        ok: false,
        reason: "invalid-target",
        detail: `Task ${id} cannot be created with terminal status ${input.status}.`,
      }
    }
    if (await taskIsKnown(this.store, id)) return { ok: false, reason: "conflict", conflict: true, detail: existingTaskDetail(id) }
    const brokenBody = brokenBodyRule(input.body)
    if (brokenBody) return { ok: false, reason: "invalid-target", detail: brokenBody }
    const focusCheck = this.focus.resolveForCreate(input)
    if (!focusCheck.ok) return { ok: false, reason: "invalid-target", detail: focusCheck.detail }
    const blockedBy = [...(input.blockedBy ?? [])]
    // The task's own id is no predecessor that is missing: it is the task being created
    // right now, and a task that waits for itself is a cycle - the cycle check names it.
    const missing = await missingPredecessorDetail(
      this.store,
      blockedBy.filter((predecessor) => predecessor !== id),
    )
    if (missing) return { ok: false, reason: "invalid-target", detail: missing }
    const cycle = await detectCycle(this.store, id, blockedBy)
    if (cycle) return { ok: false, reason: "blocked", detail: `The dependency cycle ${cycle.join(" -> ")} would close.` }
    const stamp = now.toISOString()
    const task: Task = {
      id,
      schemaVersion: WORK_SCHEMA_VERSION,
      type: "task",
      title: input.title,
      status: input.status ?? "open",
      project: input.project,
      ...(input.requirements ? { requirements: input.requirements } : {}),
      ...requirementContextFields(input),
      ...(input.chain ? { chain: input.chain } : {}),
      blockedBy,
      verification: (input.verification ?? []).map((item) => ({ check: item.check, status: item.status ?? "pending" })),
      notes: [],
      ...(input.batch ? { batch: applyBatchMarking(undefined, input.batch) } : {}),
      ...(focusCheck.steps ? { taskFocus: focusCheck.steps } : {}),
      ...(input.worktree ? { worktree: input.worktree } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      commits: [...(input.commits ?? [])],
      requestIds: [...(input.requestIds ?? [])],
      body: input.body ?? "",
      createdAt: stamp,
      updatedAt: stamp,
    }
    const written = await writeTask(this.store, task, undefined, { conflictDetail: `Task ${id} already exists.` })
    return written
  }

  async getTask(id: string): Promise<Task | undefined> {
    const stored = await this.store.getTask(id)
    return stored?.value
  }

  async listTasks(filter?: { project?: string; chain?: string; status?: TaskStatus }): Promise<Task[]> {
    const docs = await this.store.listTasks(filter)
    return docs.map((doc) => doc.value)
  }

  /**
   * Change the fields of a task.
   *
   * The claim and the checklist are not patchable: they move through `claimTask`,
   * `releaseTask` and `updateVerification`, each with its own guard.
   */
  async updateTask(id: string, patch: TaskPatch, opts?: WriteOptions): Promise<WorkOutcome<Task>> {
    const stored = await this.store.getTask(id)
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
      const validated = this.focus.validateSteps(patch.taskFocus)
      if (!validated.ok) return { ok: false, reason: "invalid-target", detail: validated.detail }
      next.taskFocus = validated.steps
    }
    if (patch.blockedBy !== undefined) {
      const blockedBy = [...patch.blockedBy]
      const missing = await missingPredecessorDetail(this.store, blockedBy)
      if (missing) return { ok: false, reason: "invalid-target", detail: missing }
      const cycle = await detectCycle(this.store, id, blockedBy)
      if (cycle) return { ok: false, reason: "blocked", detail: `The dependency cycle ${cycle.join(" -> ")} would close.` }
      next.blockedBy = blockedBy
    }
    if (patch.status !== undefined && isTerminalStatus(patch.status)) {
      return { ok: false, reason: "invalid-target", detail: `Task ${id} is closed through closeTask - it checks the verification checklist.` }
    }
    next.updatedAt = nowIso(opts?.now)
    return await writeTask(this.store, next, stored.rev, { before: task, sessionId: opts?.sessionId })
  }

  /**
   * Write the room plan of a batch task.
   *
   * The plan says in which 5-hour windows the batch task runs. Only quotapus knows that,
   * so the plan is written through its own way and not through the update of a task: a
   * caller that marks a task as batch work never decides when it runs.
   */
  async setRoomPlan(taskId: string, plan: RoomPlan, opts?: WriteOptions): Promise<WorkOutcome<Task>> {
    const stored = await this.store.getTask(taskId)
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
    return await writeTask(this.store, next, stored.rev, { before: task, sessionId: opts?.sessionId })
  }

  /**
   * The tasks that can be worked on right now.
   *
   * A task is ready when it is `open` (or `ongoing` with a lease that ran out), holds no
   * active lease, and every predecessor of its `blockedBy` list is `closed`.
   */
  /** Claim a task for a session: the lease is 30 minutes, the attempt is the fence. */
  async claimTask(params: ClaimParams): Promise<WorkOutcome<Task>> {
    const res = await this.leases.claim(params)
    if (res.ok && res.value) await this.focus.onClaim(res.value, params.sessionId, clockMs(params.now))
    return res
  }

  /** Extend the lease of a claim the session still holds. */
  async renewLease(params: RenewLeaseParams): Promise<WorkOutcome<Task>> {
    return await this.leases.renew(params)
  }

  /** Give a claim back. */
  async releaseTask(params: ReleaseParams): Promise<WorkOutcome<Task>> {
    const res = await this.leases.release(params)
    if (res.ok && res.value) await this.focus.onReleaseOrClose(res.value, params.sessionId)
    return res
  }

  /** Conclude or skip the active focus step of a task in strict declared order. */
  async updateFocusStep(params: UpdateFocusStepParams): Promise<WorkOutcome<Task>> {
    return await this.focus.updateStep(params)
  }

  /** Update one item of the "done when" checklist. */
  async updateVerification(params: UpdateVerificationParams): Promise<WorkOutcome<Task>> {
    return await this.checklist.updateItem(params)
  }

  /** Rename one item of the "done when" checklist. */
  async renameVerification(params: RenameVerificationParams): Promise<WorkOutcome<Task>> {
    return await this.checklist.renameItem(params)
  }

  /** Add a note to a task. */
  async addTaskNote(params: AddTaskNoteParams): Promise<WorkOutcome<Task>> {
    return await this.checklist.addNote(params)
  }

  /** Close a task - the checklist and task focus decide whether it is done. */
  async closeTask(params: CloseTaskParams): Promise<WorkOutcome<Task>> {
    const res = await this.checklist.close(params)
    if (res.ok && res.value) await this.focus.onReleaseOrClose(res.value, params.sessionId)
    return res
  }

  async listReadyTasks(filter?: { project?: string; chain?: string; now?: Date; ignoreRoomPlan?: boolean }): Promise<Task[]> {
    const nowMs = clockMs(filter?.now)
    const activeStatuses: readonly TaskStatus[] = ["open", "ongoing"]
    const fetched = (await this.store.listTasks({
      statuses: activeStatuses,
      ...(filter?.project ? { project: filter.project } : {}),
      ...(filter?.chain ? { chain: filter.chain } : {}),
    })).map((doc) => doc.value)
    const byId = new Map(fetched.map((doc) => [doc.id, doc]))
    const candidates = fetched.filter((task) => activeStatuses.includes(task.status))
    if (candidates.length === fetched.length) {
      const missing = Array.from(new Set(candidates.flatMap((t) => t.blockedBy).filter((id) => !byId.has(id))))
      if (missing.length > 0) {
        for (const dep of await this.store.listTasks({ ids: missing })) byId.set(dep.value.id, dep.value)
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

  // --- Incidents --------------------------------------------------------------

  /** Create an incident. */
  async createIncident(input: CreateIncidentInput): Promise<WorkOutcome<Incident>> {
    return await incidents.createIncident(this.store, input)
  }

  async getIncident(id: string): Promise<Incident | undefined> {
    return await incidents.getIncident(this.store, id)
  }

  async listIncidents(filter?: { project?: string; status?: IncidentStatus }): Promise<Incident[]> {
    return await incidents.listIncidents(this.store, filter)
  }

  /** Change the fields of an incident. */
  async updateIncident(id: string, patch: IncidentPatch, opts?: WriteOptions): Promise<WorkOutcome<Incident>> {
    return await incidents.updateIncident(this.store, id, patch, opts)
  }

  /** Name the task that remediates an incident (the link is added once). */
  async linkIncidentTask(incidentId: string, taskId: string): Promise<WorkOutcome<Incident>> {
    return await incidents.linkIncidentTask(this.store, incidentId, taskId)
  }

  /** Close an incident: the status becomes `resolved`, the root cause is recorded. */
  async resolveIncident(params: {
    incidentId: string
    rootCause?: string
    now?: Date
  }): Promise<WorkOutcome<Incident>> {
    return await incidents.resolveIncident(this.store, params)
  }
}
