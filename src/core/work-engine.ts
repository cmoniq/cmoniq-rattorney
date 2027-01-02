import type { Incident, IncidentStatus, Task, TaskPatch, TaskStatus } from "./work-model.js"
import type { IncidentFilter, Store, TaskFilter } from "../store/types.js"
import { matchesTagsFilter } from "./tags.js"
import {
  matchesTaskHandoffFilter,
  type TaskHandoffActor,
  type TaskHandoffInput,
} from "./task-handoff.js"
import { readQuotapusWeeklyShare, type ShareLeftReader } from "./quotapus-limits.js"
import { reportCompletedTaskObservation, type TaskObservationReporter } from "./quotapus-observations.js"
import type { ReservationTelemetryOrigin } from "./reservation-telemetry.js"
import { nowMs as clockMs } from "./work-clock.js"
import type { RoomPlan } from "./room-plan.js"
import type { WorkOutcome, WriteOptions } from "./work-outcome.js"
import type { TaskCapabilityAssessment, WorkEngineFocusOptions } from "./task-focus.js"
import { TaskFocusController, type UpdateFocusStepParams } from "./task-focus-engine.js"
import {
  TaskChecklist,
  type AddTaskNoteParams,
  type CloseTaskParams,
  type RenameVerificationParams,
  type UpdateVerificationParams,
} from "./task-checklist.js"
import { TaskLease, type ClaimParams, type ReleaseParams, type RenewLeaseParams } from "./task-lease.js"
import { recordMergedPrDelivery, type RecordMergedDeliveryInput } from "./task-delivery.js"
import { clearTaskVeto, recordTaskVeto, type ClearVetoParams, type RecordVetoParams } from "./task-veto.js"
import { removeTaskLinkRecord, upsertTaskLinkRecord } from "./task-links.js"
import { applyApprovedDecision, type ApplyDecisionParams, type DecisionOutcome } from "./task-decision.js"
import { snoozeTaskRecord, type SnoozeTaskParams } from "./task-wakeup.js"
import { publishDeferredWakeups } from "./task-wakeup-publish.js"
import {
  createTaskRecord,
  listReadyTaskRecords,
  setTaskRoomPlan,
  setTaskRoomPlans,
  updateTaskRecord,
  type CreateTaskInput,
  type RoomPlanBatchEntry,
  type RoomPlanBatchResult,
} from "./task-mutations.js"
import * as incidents from "./work-incident-engine.js"
import type { CreateIncidentInput, IncidentPatch } from "./work-incident-engine.js"
import { findOpenRemediationTasks, type OpenRemediationTaskWarning } from "./incident-open-tasks.js"
import {
  handleStaleTaskRequestsOnTransition,
  type StaleTaskRequestDeps,
} from "./stale-task-requests.js"

export type { CreateIncidentInput, IncidentPatch } from "./work-incident-engine.js"
export type { ClaimParams, ReleaseParams } from "./task-lease.js"
export type {
  MissingStepCapabilities,
  PublishedFocusState,
  TaskCapabilityAssessment,
  WorkEngineFocusOptions,
} from "./task-focus.js"

/** Engine-level task list filter extending store `TaskFilter` with structured handoff selectors (`SRQ-RAT-211`). */
export interface TaskListFilter extends TaskFilter {
  readonly handoffTo?: TaskHandoffActor
  readonly host?: string
}

/** Optional focus, stale-request, and quotapus observation dependencies injectable into WorkEngine. */
export interface WorkEngineOptions extends WorkEngineFocusOptions {
  /** Override local live-session discovery when evaluating stale task-linked requests (`SRQ-RAT-232`). */
  readonly staleTaskRequestDeps?: StaleTaskRequestDeps
  /** Override best-effort completed-task observation reporting to quotapus (`SRQ-RAT-233`). */
  readonly taskObservationReporter?: TaskObservationReporter
  /** Override fetch implementation for best-effort quotapus observation pushes (`SRQ-RAT-233`). */
  readonly observationFetch?: typeof fetch
}
/** Parameters for recording an atomic structured handoff (and releasing any active claim, `SRQ-RAT-210`). */
export interface HandoffTaskParams extends Omit<ReleaseParams, "handoff"> {
  readonly handoff: TaskHandoffInput
}
export type { UpdateFocusStepParams } from "./task-focus-engine.js"
export type { CreateTaskInput, RoomPlanBatchEntry, RoomPlanBatchFailure, RoomPlanBatchResult } from "./task-mutations.js"
export type { RecordMergedDeliveryInput } from "./task-delivery.js"
export type { ClearVetoParams, RecordVetoParams } from "./task-veto.js"
export type { ApplyDecisionParams, DecisionOutcome } from "./task-decision.js"
export type { SnoozeTaskParams } from "./task-wakeup.js"
export type { WorkOutcome, WorkRefusal, WriteGuard, WriteOptions } from "./work-outcome.js"
export type { TaskPatch } from "./work-model.js"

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
  private readonly publishEnv: NodeJS.ProcessEnv | undefined
  private readonly staleTaskRequestDeps: StaleTaskRequestDeps | undefined
  private readonly taskObservationReporter: TaskObservationReporter | undefined
  private readonly observationFetch: typeof fetch | undefined

  constructor(
    private readonly store: Store,
    private readonly shareLeftReader: ShareLeftReader = readQuotapusWeeklyShare,
    focusOptions: WorkEngineOptions = {},
  ) {
    this.focus = new TaskFocusController(store, focusOptions)
    this.leases = new TaskLease(store, shareLeftReader, (task, catalog) =>
      this.focus.checkClaimCapabilities(task, catalog),
    )
    this.checklist = new TaskChecklist(store, shareLeftReader)
    this.publishEnv = focusOptions.env
    this.staleTaskRequestDeps = focusOptions.staleTaskRequestDeps
    this.taskObservationReporter = focusOptions.taskObservationReporter
    this.observationFetch = focusOptions.observationFetch
  }

  /** Evaluate required step capabilities of a task against this machine's ability catalog (SRQ-RAT-182). */
  assessTaskCapabilities(task: Pick<Task, "id" | "taskFocus">): TaskCapabilityAssessment {
    return this.focus.assessTaskCapabilities(task)
  }

  // --- Tasks -----------------------------------------------------------------

  /** Create a task. */
  async createTask(input: CreateTaskInput): Promise<WorkOutcome<Task>> {
    const res = await createTaskRecord(this.store, this.focus, input)
    if (res.ok && res.value?.wakeUp !== undefined) {
      await publishDeferredWakeups(this.store, this.publishEnv)
    }
    return res
  }

  async getTask(id: string): Promise<Task | undefined> {
    const stored = await this.store.getTask(id)
    return stored?.value
  }

  async listTasks(filter?: TaskListFilter): Promise<Task[]> {
    const { handoffTo, host, ...storeFilter } = filter ?? {}
    const docs = await this.store.listTasks(filter ? storeFilter : undefined)
    // Re-check tags and handoff selectors in engine so filtering holds across every backend.
    return docs
      .map((doc) => doc.value)
      .filter(
        (task) =>
          matchesTagsFilter(task.tags, filter?.tags) &&
          matchesTaskHandoffFilter(task, { handoffTo, host, readyMode: false }),
      )
  }

  /** Change the fields of a task. */
  async updateTask(id: string, patch: TaskPatch, opts?: WriteOptions): Promise<WorkOutcome<Task>> {
    const before = await this.getTask(id)
    const res = await updateTaskRecord(this.store, this.focus, id, patch, opts)
    if (res.ok && res.value && (before?.wakeUp !== undefined || res.value.wakeUp !== undefined)) {
      await publishDeferredWakeups(this.store, this.publishEnv)
    }
    return res
  }

  /** Record the base-branch commit list of a merged pull request on a task (`SRQ-RAT-205`). */
  async recordMergedDelivery(input: RecordMergedDeliveryInput): Promise<WorkOutcome<Task>> {
    return await recordMergedPrDelivery(this.store, input)
  }

  /** Upsert one external link by key on a task (`SRQ-RAT-232`). */
  async upsertTaskLink(
    taskId: string,
    link: unknown,
    opts?: WriteOptions & { readonly pathKey?: string },
  ): Promise<WorkOutcome<Task>> {
    return await upsertTaskLinkRecord(this.store, taskId, link, opts)
  }

  /** Remove one external link by key from a task (`SRQ-RAT-232`). */
  async removeTaskLink(taskId: string, key: unknown, opts?: WriteOptions): Promise<WorkOutcome<Task>> {
    return await removeTaskLinkRecord(this.store, taskId, key, opts)
  }

  /** Record an explicit developer veto on a waiting, ongoing, or resolved task (`SRQ-RAT-201`, `SRQ-RAT-207`). */
  async recordVeto(params: RecordVetoParams): Promise<WorkOutcome<Task>> {
    return await recordTaskVeto(this.store, params)
  }

  /** Clear a recorded veto on a task (full-access developer action only). */
  async clearVeto(params: ClearVetoParams): Promise<WorkOutcome<Task>> {
    return await clearTaskVeto(this.store, params)
  }

  /** Idempotently apply an approved decision to a single task (`SRQ-RAT-202`, `SRQ-RAT-204`). */
  async applyDecision(params: ApplyDecisionParams): Promise<DecisionOutcome> {
    const res = await applyApprovedDecision(this.store, params)
    if (res.ok && !res.alreadyApplied && res.value) {
      if (res.value.status === "dropped" || res.value.status === "declined") {
        await this.focus.onReleaseOrClose(res.value, {
          callerSessionId: params.sessionId,
          before: res.before,
          nowMs: clockMs(params.now),
        })
      }
      if (res.before?.wakeUp !== undefined || res.value.wakeUp !== undefined) {
        await publishDeferredWakeups(this.store, this.publishEnv)
      }
    }
    return res
  }

  /** Snooze (or clear snooze on) a waiting task carrying a wake-up trigger (`SRQ-RAT-196`). */
  async snoozeTask(params: SnoozeTaskParams): Promise<WorkOutcome<Task>> {
    const res = await snoozeTaskRecord(this.store, params)
    if (res.ok && res.value) {
      await publishDeferredWakeups(this.store, this.publishEnv)
    }
    return res
  }

  /** Write the room plan of a batch task. */
  async setRoomPlan(taskId: string, plan: RoomPlan, opts?: WriteOptions): Promise<WorkOutcome<Task>> {
    return await setTaskRoomPlan(this.store, taskId, plan, opts)
  }

  /** Write room plans for a batch of tasks in one bulk read and batched store write. */
  async setRoomPlans(
    entries: readonly RoomPlanBatchEntry[],
    opts?: WriteOptions,
  ): Promise<RoomPlanBatchResult> {
    return await setTaskRoomPlans(this.store, entries, opts)
  }

  /** Claim a task for a session: the lease is 30 minutes, the attempt is the fence. */
  async claimTask(params: ClaimParams): Promise<WorkOutcome<Task>> {
    const res = await this.leases.claim(params)
    if (res.ok && res.value) {
      await this.focus.onClaim(res.value, params.sessionId, clockMs(params.now), params.abilityCatalog)
    }
    return res
  }

  /** Extend the lease of a claim the session still holds. */
  async renewLease(params: RenewLeaseParams): Promise<WorkOutcome<Task>> {
    return await this.leases.renew(params)
  }

  /** Give a claim back (optionally recording a structured handoff atomically, `SRQ-RAT-210`). */
  async releaseTask(params: ReleaseParams): Promise<WorkOutcome<Task>> {
    const nowMs = clockMs(params.now)
    const { outcome, before } = await this.leases.release(params)
    if (outcome.ok && outcome.value) {
      await this.focus.onReleaseOrClose(outcome.value, {
        callerSessionId: params.sessionId, before, nowMs,
      })
      if (before?.wakeUp !== undefined || outcome.value.wakeUp !== undefined) {
        await publishDeferredWakeups(this.store, this.publishEnv)
      }
      const stale = await handleStaleTaskRequestsOnTransition({
        store: this.store,
        task: outcome.value,
        before,
        transition: { kind: "released", hasHandoff: params.handoff !== undefined },
        callerSessionId: params.sessionId,
        nowMs,
        deps: this.staleTaskRequestDeps ?? (this.publishEnv ? { env: this.publishEnv } : undefined),
      })
      await reportCompletedTaskObservation({
        task: outcome.value, before, sessionId: params.sessionId,
        reporter: this.taskObservationReporter, env: this.publishEnv, fetchImpl: this.observationFetch,
      })
      return {
        ...outcome,
        ...(stale.concludedStaleRequests.length > 0 ? { concludedStaleRequests: stale.concludedStaleRequests } : {}),
        ...(stale.openLinkedRequests.length > 0 ? { openLinkedRequests: stale.openLinkedRequests } : {}),
      }
    }
    return outcome
  }

  /** Atomically record a structured handoff, append a handoff note, and release any active claim (`SRQ-RAT-210`). */
  async handoffTask(params: HandoffTaskParams): Promise<WorkOutcome<Task>> {
    return await this.releaseTask(params)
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
    const nowMs = clockMs(params.now)
    const { outcome, before } = await this.checklist.close(params)
    if (outcome.ok && outcome.value) {
      await this.focus.onReleaseOrClose(outcome.value, {
        callerSessionId: params.sessionId, before, nowMs,
      })
      if (before?.wakeUp !== undefined || outcome.value.wakeUp !== undefined) {
        await publishDeferredWakeups(this.store, this.publishEnv)
      }
      const stale = await handleStaleTaskRequestsOnTransition({
        store: this.store,
        task: outcome.value,
        before,
        transition: { kind: "closed", resolution: outcome.value.resolution ?? params.resolution ?? "completed" },
        callerSessionId: params.sessionId,
        nowMs,
        deps: this.staleTaskRequestDeps ?? (this.publishEnv ? { env: this.publishEnv } : undefined),
      })
      await reportCompletedTaskObservation({
        task: outcome.value, before, sessionId: params.sessionId,
        reporter: this.taskObservationReporter, env: this.publishEnv, fetchImpl: this.observationFetch,
      })
      return {
        ...outcome,
        ...(stale.concludedStaleRequests.length > 0 ? { concludedStaleRequests: stale.concludedStaleRequests } : {}),
        ...(stale.openLinkedRequests.length > 0 ? { openLinkedRequests: stale.openLinkedRequests } : {}),
      }
    }
    return outcome
  }

  /** The tasks that can be worked on right now. */
  async listReadyTasks(filter?: {
    project?: string
    chain?: string
    tags?: readonly string[]
    host?: string
    sessionId?: string
    origin?: ReservationTelemetryOrigin
    now?: Date
    ignoreRoomPlan?: boolean
  }): Promise<Task[]> {
    return await listReadyTaskRecords(this.store, filter)
  }

  // --- Incidents --------------------------------------------------------------

  /** Create an incident. */
  async createIncident(input: CreateIncidentInput): Promise<WorkOutcome<Incident>> {
    return await incidents.createIncident(this.store, input)
  }

  async getIncident(id: string): Promise<Incident | undefined> {
    return await incidents.getIncident(this.store, id)
  }

  async listIncidents(filter?: IncidentFilter): Promise<Incident[]> {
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

  /** Return unfinished linked remediation tasks (`open`, `ongoing`, `blocked`) for an incident. */
  async findOpenRemediationTasks(incident: Incident): Promise<OpenRemediationTaskWarning[]> {
    return await findOpenRemediationTasks(this.store, incident)
  }
}
