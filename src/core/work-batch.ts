import type { BatchConfig } from "../charter/types.js"
import type { ServedModelsReading } from "./quotapus-models.js"
import type { ShareLeftReading } from "./quotapus-limits.js"
import type { RoomPlan } from "./room-plan.js"
import type { TaskBatch } from "./work-model.js"

/**
 * The batch marking of a task: the model that runs it and the room it is expected to use.
 *
 * The marking is what makes a task a batch task (SRQ-RAT-144). It is read here once, so
 * that the command line, the OpenCode tool and the MCP tool refuse the same markings.
 */

/** The model of a batch task and the share of the week it is expected to use. */
export interface BatchMarking {
  /** The quotapus model that runs the task. */
  model: string
  /** The share of the weekly window the task is expected to use (0 < x <= 1). */
  roomEstimate: number
  /** When true, only an isolated-agent worker may start this batch task (`SRQ-TKB-027`). */
  requiresIsolation?: boolean
}

/**
 * The outcome of reading a batch marking.
 *
 * The warning travels with the outcome: a model that was checked against an old list of
 * the models of quotapus - or that could not be checked at all - is marked anyway, and the
 * caller says so.
 */
export type BatchMarkingRead =
  | { ok: true; marking: BatchMarking; warning?: string }
  | { ok: false; detail: string; warning?: string }

/**
 * Read a batch marking.
 *
 * The reading is pure: it reads what the caller named and touches nothing else. The room
 * estimate is a share of the week, so it lies between 0 (nothing) and 1 (the whole week)
 * - a share above one would ask for more room than the subscription has.
 *
 * The model has to be one that quotapus serves. That check asks quotapus and reads the
 * registry of the tools of the machine, so it is a step of its own: `checkBatchModel`.
 *
 * @param model the model, as the caller named it.
 * @param roomEstimate the share of the week, as the caller named it.
 */
export function readBatchMarking(
  model: unknown,
  roomEstimate: unknown,
  options?: { readonly requiresIsolation?: unknown },
): BatchMarkingRead {
  if (typeof model !== "string" || model.trim() === "") {
    return { ok: false, detail: "A batch task names the quotapus model that runs it." }
  }
  if (typeof roomEstimate !== "number" || !Number.isFinite(roomEstimate)) {
    return { ok: false, detail: "A batch task names its room estimate as a number." }
  }
  if (roomEstimate <= 0 || roomEstimate > 1) {
    return {
      ok: false,
      detail: `The room estimate of a batch task is a share of the week between 0 and 1, but it is ${roomEstimate}.`,
    }
  }
  let requiresIsolation: boolean | undefined
  if (options?.requiresIsolation !== undefined) {
    if (typeof options.requiresIsolation !== "boolean") {
      return { ok: false, detail: "requiresIsolation of a batch marking must be a boolean." }
    }
    requiresIsolation = options.requiresIsolation
  }
  return {
    ok: true,
    marking: {
      model: model.trim(),
      roomEstimate,
      ...(requiresIsolation !== undefined ? { requiresIsolation } : {}),
    },
  }
}

/** The outcome of the check of the model of a batch marking. */
export type BatchModelCheck =
  | { ok: true; warning?: string }
  | { ok: false; detail: string; warning?: string }

/** The refusal of a model that quotapus does not serve - it names the models it serves. */
function unservedDetail(model: string, models: readonly string[]): string {
  return `The model "${model}" is not a model that quotapus serves. quotapus serves: ${models.join(", ")}.`
}

/**
 * Check the model of a batch marking against the models that quotapus serves (SRQ-RAT-158).
 *
 * quotapus answers first: its answer is the truth of the moment. When it does not answer,
 * the models it last wrote into the registry of the tools are the truth of the last time it
 * answered - the model is checked against them and the caller is warned that the list may
 * be outdated. When the registry names no models either, the model cannot be checked at
 * all: the marking goes on with a warning that says so.
 *
 * @param model the model of the marking.
 * @param readServed the reader of the models quotapus serves.
 * @param readRegistry the reader of the models of the registry of the tools.
 */
export async function checkBatchModel(
  model: string,
  readServed: () => Promise<ServedModelsReading>,
  readRegistry: () => string[] | undefined,
): Promise<BatchModelCheck> {
  const served = await readServed()
  if (served.state === "known") {
    if (served.models.includes(model)) return { ok: true }
    return { ok: false, detail: unservedDetail(model, served.models) }
  }
  const recorded = readRegistry()
  if (recorded !== undefined && recorded.length > 0) {
    const warning =
      `quotapus did not answer (${served.reason}); the model was checked against the models it last recorded, which may be outdated.`
    if (recorded.includes(model)) return { ok: true, warning }
    return { ok: false, detail: unservedDetail(model, recorded), warning }
  }
  return {
    ok: true,
    warning: `The model "${model}" could not be checked: quotapus did not answer (${served.reason}) and the registry of the tools names no models of quotapus.`,
  }
}

/** The outcome of choosing the model of a marking that names none. */
export type BatchModelChoice = { ok: true; model: string } | { ok: false; detail: string }

/**
 * Choose the model of a batch marking that names none (SRQ-RAT-160).
 *
 * The rules of the configuration decide: the model of the first rule that names the
 * project of the task, else the default model of the configuration. A configuration that
 * names neither leaves the marking without a model - and a batch task without a model is
 * no batch task, so the marking is refused with the key that sets the default.
 *
 * @param project the project of the task.
 * @param batch the `batch` section of the configuration.
 * @param configPath the path of the configuration file - the refusal names it.
 */
export function chooseBatchModel(
  project: string | undefined,
  batch: BatchConfig | undefined,
  configPath: string,
): BatchModelChoice {
  const name = project?.trim()
  if (name) {
    const rule = (batch?.model_rules ?? []).find((entry) =>
      entry.projects.some((project) => project.trim() === name),
    )
    if (rule) return { ok: true, model: rule.model.trim() }
  }
  const fallback = batch?.default_model?.trim()
  if (fallback) return { ok: true, model: fallback }
  return {
    ok: false,
    detail: `No model was given and the configuration names no default: set batch.default_model in ${configPath}.`,
  }
}

/**
 * Apply a batch marking to the batch of a task.
 *
 * A marking of another model drops the room plan and the readings of the share left: they
 * describe the room of the model that is no longer named.
 */
export function applyBatchMarking(batch: TaskBatch | undefined, marking: BatchMarking): TaskBatch {
  const requiresIsolation =
    marking.requiresIsolation !== undefined
      ? marking.requiresIsolation
      : batch && batch.model === marking.model
        ? batch.requiresIsolation
        : undefined
  if (batch && batch.model === marking.model) {
    const next: TaskBatch = { ...batch, roomEstimate: marking.roomEstimate }
    if (requiresIsolation) next.requiresIsolation = true
    else delete next.requiresIsolation
    return next
  }
  return {
    model: marking.model,
    roomEstimate: marking.roomEstimate,
    ...(requiresIsolation ? { requiresIsolation: true } : {}),
  }
}

/**
 * Apply a room plan to the batch of a task.
 *
 * Only quotapus writes the plan, so it is never part of the patch of a task: a caller
 * that marks a task as batch work cannot write the plan that decides when it runs.
 */
export function applyRoomPlan(batch: TaskBatch | undefined, plan: RoomPlan): TaskBatch | undefined {
  if (!batch) return undefined
  return { ...batch, roomPlan: plan }
}

/**
 * The measured use of a batch task: the share it used between the claim and the close.
 *
 * The share left falls while the task runs, so the difference of the two readings is the
 * share the task used. A reading that is unknown makes the use unknown too - a number
 * that cannot be read is not a number.
 */
export function measuredUse(
  atClaim: ShareLeftReading | undefined,
  atClose: ShareLeftReading | undefined,
): ShareLeftReading | undefined {
  if (!atClaim || !atClose) return undefined
  if (atClaim.state === "unknown") {
    return { state: "unknown", reason: atClaim.reason ?? "The share left at the claim is unknown.", readAt: atClose.readAt }
  }
  if (atClose.state === "unknown") {
    return { state: "unknown", reason: atClose.reason ?? "The share left at the close is unknown.", readAt: atClose.readAt }
  }
  const used = (atClaim.shareLeft ?? 0) - (atClose.shareLeft ?? 0)
  return { state: "known", shareLeft: used, readAt: atClose.readAt }
}
