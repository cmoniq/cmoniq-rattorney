import { clearFocus, readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import {
  isClaimActive,
  isTerminalStatus,
  type FocusStepActionInput,
  type Task,
  type TaskFocusStep,
  type TaskFocusStepInput,
} from "./work-model.js"
import { checkFence, type WorkOutcome, type WriteGuard } from "./work-outcome.js"
import { writeTask } from "./work-store.js"
import {
  clearFocusUnloadReason,
  clearTaskFocusLock,
  readAbilityCatalogData,
  readTaskFocusLock,
  taskRequiresFocus,
  validateTaskFocusSteps,
  writeFocusUnloadReason,
  writeTaskFocusLock,
  type AbilityCatalogData,
  type FocusStatePublisher,
  type PublishedFocusState,
  type TaskFocusValidation,
  type WorkEngineFocusOptions,
} from "./task-focus.js"
import { deriveShortTaskId } from "./task-short-id.js"
import { publishFocusToRizzstructions } from "./task-focus-publish.js"

/** Parameters for advancing (concluding or skipping) the active focus step of a task. */
export interface UpdateFocusStepParams extends FocusStepActionInput, WriteGuard {
  taskId: string
  now?: Date
}

/** Context passed when a task is released or closed so focus unloading touches only affected sessions. */
export interface ReleaseOrCloseFocusContext {
  readonly callerSessionId?: string
  /** Task state immediately before the release or close transition. */
  readonly before?: Task
  /** Clock timestamp (ms) used to evaluate whether a claim lease was active. */
  readonly nowMs: number
}

/**
 * Return the session that actively held the task's claim immediately before a release or close,
 * or `undefined` when the task had no claim, was already released with an expired lease, or
 * was already closed.
 */
function activeClaimSessionBeforeTransition(before: Task | undefined, nowMs: number): string | undefined {
  if (!before?.claim || isTerminalStatus(before.status)) return undefined
  if (before.status === "ongoing" || isClaimActive(before.claim, nowMs)) {
    return before.claim.sessionId
  }
  return undefined
}

/**
 * Deterministic focus-step lifecycle controller for `WorkEngine` (SRQ-RAT-181, SRQ-RAT-182).
 *
 * Mirrors `TaskLease` and `TaskChecklist`: owns catalog validation, focus-step progression,
 * session lower-bound locking, and rizzstructions focus publication.
 */
export class TaskFocusController {
  constructor(
    private readonly store: Store,
    private readonly options: WorkEngineFocusOptions = {},
  ) {}

  private env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env
  }

  private readCatalog(): AbilityCatalogData | undefined {
    return this.options.readCatalog
      ? this.options.readCatalog()
      : readAbilityCatalogData(this.env())
  }

  private async publish(sessionId: string, focus: PublishedFocusState): Promise<void> {
    const publisher: FocusStatePublisher =
      this.options.publishFocus ??
      ((session, state) => publishFocusToRizzstructions(session, state, this.env()))
    await publisher(sessionId, focus)
  }

  /** Validate and resolve taskFocus steps against the machine ability catalog. */
  validateSteps(steps: readonly TaskFocusStepInput[]): TaskFocusValidation {
    return validateTaskFocusSteps(steps, this.readCatalog())
  }

  /** Validate taskFocus on task creation, enforcing the mandatory gate on batch and audit-plans tasks. */
  resolveForCreate(input: {
    taskFocus?: readonly TaskFocusStepInput[]
    batch?: unknown
    chain?: string
  }): { ok: true; steps?: readonly TaskFocusStep[] } | { ok: false; detail: string } {
    if (input.taskFocus !== undefined) {
      const validated = this.validateSteps(input.taskFocus)
      return validated.ok ? { ok: true, steps: validated.steps } : validated
    }
    if (taskRequiresFocus(input)) {
      return {
        ok: false,
        detail:
          "Creating a batch task or an audit-plans task requires a taskFocus: specify at least one focus step with a label and a focus profile or abilities.",
      }
    }
    return { ok: true }
  }

  /** Apply the claimed task's active focus step (or clear any earlier focus when claiming a task without taskFocus). */
  async onClaim(task: Task, sessionId: string, nowMs: number): Promise<void> {
    const env = this.env()
    const stamp = new Date(nowMs).toISOString()
    if (!task.taskFocus || task.taskFocus.length === 0) {
      const hadPrior = readFocus(sessionId, env) !== undefined || readTaskFocusLock(sessionId, env) !== undefined
      if (!hadPrior) return
      clearTaskFocusLock(sessionId, env)
      clearFocus(sessionId, env)
      writeFocusUnloadReason(
        sessionId,
        { kind: "task-claimed", taskId: task.id, shortId: deriveShortTaskId(task.id), at: stamp },
        env,
      )
      await this.publish(sessionId, { abilities: [], unloaded: true })
      return
    }
    clearTaskFocusLock(sessionId, env)
    clearFocus(sessionId, env)
    const activeIndex = task.taskFocus.findIndex((step) => step.status === "active")
    if (activeIndex === -1) {
      writeFocusUnloadReason(
        sessionId,
        { kind: "task-claimed", taskId: task.id, shortId: deriveShortTaskId(task.id), at: stamp },
        env,
      )
      await this.publish(sessionId, { abilities: [], unloaded: true })
      return
    }
    const step = task.taskFocus[activeIndex]
    clearFocusUnloadReason(sessionId, env)
    writeFocus(
      sessionId,
      { requests: [], abilities: [...step.resolvedAbilities], setAt: nowMs, toolCalls: 0 },
      env,
    )
    writeTaskFocusLock(
      sessionId,
      {
        taskId: task.id,
        stepIndex: activeIndex + 1,
        stepLabel: step.label,
        requiredAbilities: [...step.resolvedAbilities],
      },
      env,
    )
    await this.publish(sessionId, { abilities: [...step.resolvedAbilities] })
  }

  /**
   * Unload task focus and remove lower-bound lock when a task is released or closed.
   *
   * Touches a session's focus only when that session held the claim of this task (and has not
   * switched its task-focus lock to another task) or holds the lower-bound lock of this very task
   * (SRQ-RAT-182).
   */
  async onReleaseOrClose(task: Task, context: ReleaseOrCloseFocusContext): Promise<void> {
    if (!task.taskFocus || task.taskFocus.length === 0) return
    const env = this.env()
    const sessions = new Set<string>()

    const claimHolder = activeClaimSessionBeforeTransition(context.before, context.nowMs)
    if (claimHolder) {
      const lock = readTaskFocusLock(claimHolder, env)
      if (!lock || lock.taskId === task.id) sessions.add(claimHolder)
    }

    for (const candidate of [context.callerSessionId, task.claim?.sessionId]) {
      if (!candidate || sessions.has(candidate)) continue
      const lock = readTaskFocusLock(candidate, env)
      if (lock?.taskId === task.id) sessions.add(candidate)
    }

    const activeStepIdx = context.before?.taskFocus?.findIndex((step) => step.status === "active") ?? -1
    const activeStepBefore = activeStepIdx >= 0 ? context.before?.taskFocus?.[activeStepIdx] : undefined
    const unloadKind = isTerminalStatus(task.status) ? "task-closed" : "task-released"
    const unloadAt = new Date(context.nowMs).toISOString()

    for (const session of sessions) {
      clearTaskFocusLock(session, env)
      clearFocus(session, env)
      writeFocusUnloadReason(
        session,
        {
          kind: unloadKind,
          taskId: task.id,
          shortId: deriveShortTaskId(task.id),
          ...(activeStepBefore ? { stepIndex: activeStepIdx + 1, stepLabel: activeStepBefore.label } : {}),
          at: unloadAt,
        },
        env,
      )
      await this.publish(session, { abilities: [], unloaded: true })
    }
  }

  /** Conclude or skip the active focus step of a task in strict declared order. */
  async updateStep(params: UpdateFocusStepParams): Promise<WorkOutcome<Task>> {
    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
    }
    const task = stored.value
    const fence = checkFence(task, params, nowMs)
    if (fence) return { ok: false, reason: "fenced", detail: fence }

    const steps = task.taskFocus
    if (!steps || steps.length === 0) {
      return { ok: false, reason: "invalid-target", detail: `Task ${task.id} carries no task focus steps.` }
    }

    const activeIndex = steps.findIndex((step) => step.status === "active")
    if (activeIndex === -1) {
      const allFinished = steps.every((step) => step.status === "completed" || step.status === "skipped")
      return {
        ok: false,
        reason: "invalid-target",
        detail: allFinished
          ? `All focus steps on task ${task.id} are already finished.`
          : `Task ${task.id} has no active focus step. Claim the task first to activate step #1.`,
      }
    }

    const activeStep = steps[activeIndex]
    const activeNumber = activeIndex + 1
    if (params.step !== undefined) {
      if (!Number.isInteger(params.step) || params.step < 1 || params.step > steps.length) {
        return {
          ok: false,
          reason: "invalid-target",
          detail: `Focus step #${params.step} is out of range for task ${task.id} (1..${steps.length}).`,
        }
      }
      if (params.step !== activeNumber) {
        return {
          ok: false,
          reason: "invalid-target",
          detail: `Strict focus step order: step #${activeNumber} (${activeStep.label}) is active on task ${task.id}; cannot ${params.action} step #${params.step}.`,
        }
      }
    }

    if (params.action !== "conclude" && params.action !== "skip") {
      return {
        ok: false,
        reason: "invalid-target",
        detail: `Unknown focusStep action "${String(params.action)}": expected "conclude" or "skip".`,
      }
    }

    const evidence = typeof params.evidence === "string" ? params.evidence.trim() : ""
    const reason = typeof params.reason === "string" ? params.reason.trim() : ""
    if (params.action === "conclude" && !evidence) {
      return {
        ok: false,
        reason: "invalid-target",
        detail: `Concluding focus step #${activeNumber} (${activeStep.label}) requires a non-empty evidence note.`,
      }
    }
    if (params.action === "skip" && !reason) {
      return {
        ok: false,
        reason: "invalid-target",
        detail: `Skipping focus step #${activeNumber} (${activeStep.label}) requires a non-empty skip reason.`,
      }
    }

    const stamp = nowIso(params.now)
    const nextIndex = steps.findIndex(
      (step, index) => index > activeIndex && step.status === "pending",
    )
    const updatedSteps: TaskFocusStep[] = steps.map((step, index) => {
      if (index === activeIndex) {
        return params.action === "conclude"
          ? { ...step, status: "completed", evidence, updatedAt: stamp }
          : { ...step, status: "skipped", skipReason: reason, updatedAt: stamp }
      }
      if (index === nextIndex) {
        return { ...step, status: "active", updatedAt: stamp }
      }
      return { ...step }
    })

    const nextTask: Task = { ...task, taskFocus: updatedSteps, updatedAt: stamp }
    const written = await writeTask(this.store, nextTask, stored.rev, {
      before: task,
      sessionId: params.sessionId,
    })
    if (!written.ok || !written.value) return written

    const sessionId = params.sessionId ?? task.claim?.sessionId
    if (sessionId) {
      const env = this.env()
      clearTaskFocusLock(sessionId, env)
      clearFocus(sessionId, env)
      if (nextIndex !== -1) {
        const nextStep = updatedSteps[nextIndex]
        clearFocusUnloadReason(sessionId, env)
        writeFocus(
          sessionId,
          { requests: [], abilities: [...nextStep.resolvedAbilities], setAt: nowMs, toolCalls: 0 },
          env,
        )
        writeTaskFocusLock(
          sessionId,
          {
            taskId: task.id,
            stepIndex: nextIndex + 1,
            stepLabel: nextStep.label,
            requiredAbilities: [...nextStep.resolvedAbilities],
          },
          env,
        )
        await this.publish(sessionId, { abilities: [...nextStep.resolvedAbilities] })
      } else {
        writeFocusUnloadReason(
          sessionId,
          {
            kind: params.action === "conclude" ? "step-concluded" : "step-skipped",
            taskId: task.id,
            shortId: deriveShortTaskId(task.id),
            stepIndex: activeNumber,
            stepLabel: activeStep.label,
            at: stamp,
          },
          env,
        )
        await this.publish(sessionId, { abilities: [], unloaded: true })
      }
    }

    return written
  }
}
