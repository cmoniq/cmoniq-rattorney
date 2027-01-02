import { clearFocus, readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { extractCarriedProjectTargets, readActiveSessionTargets } from "./focus-gate.js"
import type { InputViolation } from "./input-patterns.js"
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
  assessTaskCapabilities,
  buildCapabilityReassignmentHint,
  clearFocusUnloadReason,
  clearTaskFocusLock,
  effectiveRecommendedCapabilities,
  effectiveRequiredCapabilities,
  formatMissingCapabilitiesClaimRefusal,
  formatMissingStepSummary,
  readAbilityCatalogData,
  readTaskFocusLock,
  resolveCapabilityRef,
  taskRequiresFocus,
  validateFocusStepActionEnvelope,
  validateTaskFocusSteps,
  writeFocusUnloadReason,
  writeTaskFocusLock,
  type AbilityCatalogData,
  type FocusStatePublisher,
  type MissingStepCapabilities,
  type PublishedFocusState,
  type TaskCapabilityAssessment,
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
  readonly before?: Task
  readonly nowMs: number
}

function activeClaimSessionBeforeTransition(before: Task | undefined, nowMs: number): string | undefined {
  if (!before?.claim || isTerminalStatus(before.status)) return undefined
  return before.status === "ongoing" || isClaimActive(before.claim, nowMs)
    ? before.claim.sessionId
    : undefined
}

/**
 * Deterministic focus-step lifecycle controller for `WorkEngine` (SRQ-RAT-181, SRQ-RAT-182).
 *
 * Owns catalog-independent step validation, pre-claim capability availability assessment,
 * focus-step progression, required-only session lower-bound locking, and rizzstructions
 * focus publication.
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

  /** Validate and normalize taskFocus steps (catalog-independent; warns on local catalog mismatch). */
  validateSteps(steps: readonly TaskFocusStepInput[]): TaskFocusValidation {
    return validateTaskFocusSteps(steps, this.readCatalog())
  }

  /** Assess whether all required capabilities of unfinished steps exist in this machine's (or caller's) catalog. */
  assessTaskCapabilities(
    task: Pick<Task, "id" | "taskFocus">,
    catalogOverride?: AbilityCatalogData,
  ): TaskCapabilityAssessment {
    const catalog = catalogOverride !== undefined ? catalogOverride : this.readCatalog()
    return assessTaskCapabilities(task, catalog)
  }

  /** Refuse claiming when any unfinished focus step declares an unavailable required capability. */
  checkClaimCapabilities(
    task: Task,
    catalogOverride?: AbilityCatalogData,
  ): WorkOutcome<Task> | undefined {
    const assessment = this.assessTaskCapabilities(task, catalogOverride)
    if (assessment.available) return undefined
    return {
      ok: false,
      reason: "missing-capabilities",
      detail: formatMissingCapabilitiesClaimRefusal(task, assessment),
      missingRequiredCapabilities: assessment.missing,
      ...(assessment.reassignmentHint ? { reassignmentHint: assessment.reassignmentHint } : {}),
    }
  }

  /** Validate taskFocus on task creation, enforcing the mandatory gate on batch and audit-plans tasks. */
  resolveForCreate(input: {
    taskFocus?: readonly TaskFocusStepInput[]
    batch?: unknown
    chain?: string
  }):
    | { readonly ok: true; readonly steps?: readonly TaskFocusStep[]; readonly warning?: string }
    | { readonly ok: false; readonly detail: string; readonly violations?: readonly InputViolation[] } {
    if (input.taskFocus !== undefined) {
      const validated = this.validateSteps(input.taskFocus)
      return validated.ok
        ? { ok: true, steps: validated.steps, ...(validated.warning ? { warning: validated.warning } : {}) }
        : validated
    }
    if (taskRequiresFocus(input)) {
      return {
        ok: false,
        detail:
          "Creating a batch task or an audit-plans task requires a taskFocus: specify at least one focus step with a non-empty label.",
      }
    }
    return { ok: true }
  }

  /** Install session focus and required-only lower-bound lock for one active step. */
  private async activateStepForSession(
    task: Task,
    step: TaskFocusStep,
    stepIndex1Based: number,
    sessionId: string,
    nowMs: number,
    catalogOverride?: AbilityCatalogData,
  ): Promise<{ missing?: MissingStepCapabilities; reassignmentHint?: string; warning?: string }> {
    const env = this.env()
    const catalog = catalogOverride !== undefined ? catalogOverride : this.readCatalog()
    const reqRes = resolveCapabilityRef(effectiveRequiredCapabilities(step), catalog)
    const recRes = resolveCapabilityRef(effectiveRecommendedCapabilities(step), catalog)

    clearTaskFocusLock(sessionId, env)
    clearFocus(sessionId, env)

    if (reqRes.missingProfiles.length > 0 || reqRes.missingAbilities.length > 0) {
      const missing: MissingStepCapabilities = {
        step: stepIndex1Based,
        label: step.label,
        catalogAbsent: reqRes.catalogAbsent,
        missingProfiles: reqRes.missingProfiles,
        missingAbilities: reqRes.missingAbilities,
      }
      const reassignmentHint = buildCapabilityReassignmentHint(task.id)
      const warning =
        `Subsequent focus step #${stepIndex1Based} (${step.label}) cannot lock its required capabilities on this machine: ` +
        `${formatMissingStepSummary(missing)}. Session left unlocked. ${reassignmentHint}`
      await this.publish(sessionId, { abilities: [], unloaded: true })
      return { missing, reassignmentHint, warning }
    }

    const requiredAbilities = [...reqRes.resolved]
    const combinedAbilities = [...new Set([...requiredAbilities, ...recRes.resolved])]
    if (requiredAbilities.length > 0) {
      writeTaskFocusLock(
        sessionId,
        { taskId: task.id, stepIndex: stepIndex1Based, stepLabel: step.label, requiredAbilities },
        env,
      )
    }
    clearFocusUnloadReason(sessionId, env)
    if (combinedAbilities.length > 0) {
      writeFocus(sessionId, { requests: [], abilities: combinedAbilities, setAt: nowMs, toolCalls: 0 }, env)
      await this.publish(sessionId, { abilities: combinedAbilities })
    } else {
      await this.publish(sessionId, { abilities: [], unloaded: true })
    }
    return {}
  }

  /** Apply the claimed task's active focus step, or carry safe project context on non-taskFocus claims. */
  async onClaim(
    task: Task,
    sessionId: string,
    nowMs: number,
    catalogOverride?: AbilityCatalogData,
  ): Promise<void> {
    const env = this.env()
    const stamp = new Date(nowMs).toISOString()
    if (!task.taskFocus || task.taskFocus.length === 0) {
      const priorFocus = readFocus(sessionId, env)
      if (priorFocus === undefined && readTaskFocusLock(sessionId, env) === undefined) return
      clearTaskFocusLock(sessionId, env)
      const catalog = catalogOverride !== undefined ? catalogOverride : this.readCatalog()
      const candidateAbilities = [...(priorFocus?.abilities ?? []), ...readActiveSessionTargets(sessionId, env)]
      const carriedTargets = extractCarriedProjectTargets(candidateAbilities, catalog?.abilities, task.project)
      if (carriedTargets.length > 0) {
        clearFocusUnloadReason(sessionId, env)
        writeFocus(
          sessionId,
          { requests: [...(priorFocus?.requests ?? [])], abilities: carriedTargets, setAt: nowMs, toolCalls: 0 },
          env,
        )
        await this.publish(sessionId, { abilities: carriedTargets })
        return
      }
      clearFocus(sessionId, env)
      writeFocusUnloadReason(sessionId, { kind: "task-claimed", taskId: task.id, shortId: deriveShortTaskId(task.id), at: stamp }, env)
      await this.publish(sessionId, { abilities: [], unloaded: true })
      return
    }
    const activeIndex = task.taskFocus.findIndex((step) => step.status === "active")
    if (activeIndex === -1) {
      clearTaskFocusLock(sessionId, env)
      clearFocus(sessionId, env)
      writeFocusUnloadReason(sessionId, { kind: "task-claimed", taskId: task.id, shortId: deriveShortTaskId(task.id), at: stamp }, env)
      await this.publish(sessionId, { abilities: [], unloaded: true })
      return
    }
    await this.activateStepForSession(
      task,
      task.taskFocus[activeIndex],
      activeIndex + 1,
      sessionId,
      nowMs,
      catalogOverride,
    )
  }

  /** Unload task focus and remove lower-bound lock when a task is released or closed. */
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
      if (readTaskFocusLock(candidate, env)?.taskId === task.id) sessions.add(candidate)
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
    const envelopeRefusal = validateFocusStepActionEnvelope(params as unknown as Record<string, unknown>)
    if (envelopeRefusal) return envelopeRefusal

    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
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
        return { ok: false, reason: "invalid-target", detail: `Focus step #${params.step} is out of range for task ${task.id} (1..${steps.length}).` }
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
      return { ok: false, reason: "invalid-target", detail: `Unknown focusStep action "${String(params.action)}": expected "conclude" or "skip".` }
    }
    const evidence = typeof params.evidence === "string" ? params.evidence.trim() : ""
    const reason = typeof params.reason === "string" ? params.reason.trim() : ""
    if (params.action === "conclude" && !evidence) {
      return { ok: false, reason: "invalid-target", detail: `Concluding focus step #${activeNumber} (${activeStep.label}) requires a non-empty evidence note.` }
    }
    if (params.action === "skip" && !reason) {
      return { ok: false, reason: "invalid-target", detail: `Skipping focus step #${activeNumber} (${activeStep.label}) requires a non-empty skip reason.` }
    }

    const stamp = nowIso(params.now)
    const nextIndex = steps.findIndex((step, index) => index > activeIndex && step.status === "pending")
    const updatedSteps: TaskFocusStep[] = steps.map((step, index) => {
      if (index === activeIndex) {
        return params.action === "conclude"
          ? { ...step, status: "completed", evidence, updatedAt: stamp }
          : { ...step, status: "skipped", skipReason: reason, updatedAt: stamp }
      }
      return index === nextIndex ? { ...step, status: "active", updatedAt: stamp } : { ...step }
    })

    const written = await writeTask(this.store, { ...task, taskFocus: updatedSteps, updatedAt: stamp }, stored.rev, {
      before: task,
      sessionId: params.sessionId,
    })
    if (!written.ok || !written.value) return written

    const sessionId = params.sessionId ?? task.claim?.sessionId
    let missingNext: MissingStepCapabilities | undefined
    let reassignmentHint: string | undefined
    let warning: string | undefined
    if (sessionId) {
      const env = this.env()
      if (nextIndex !== -1) {
        const activation = await this.activateStepForSession(written.value, updatedSteps[nextIndex], nextIndex + 1, sessionId, nowMs)
        missingNext = activation.missing
        reassignmentHint = activation.reassignmentHint
        warning = activation.warning
      } else {
        clearTaskFocusLock(sessionId, env)
        clearFocus(sessionId, env)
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

    return {
      ...written,
      ...(warning ? { warning } : {}),
      ...(missingNext ? { missingRequiredCapabilities: [missingNext] } : {}),
      ...(reassignmentHint ? { reassignmentHint } : {}),
    }
  }
}
