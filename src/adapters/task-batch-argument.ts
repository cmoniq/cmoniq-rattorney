import { configPath, loadConfig } from "../charter/config.js"
import type { BatchConfig } from "../charter/types.js"
import { readServedModels, servedModelsOfQuotapus } from "../core/quotapus-models.js"
import {
  checkBatchModel,
  chooseBatchModel,
  readBatchMarking,
  type BatchMarkingRead,
} from "../core/work-batch.js"

/**
 * The batch marking of a task in the tools.
 *
 * The command line names the model and the room estimate in two flags, the tools name them
 * in one object. The rules of the marking live in the core, so every surface refuses the
 * same markings - a batch task is the same thing wherever it is marked.
 *
 * The model is optional: a marking that names none takes the model of the rules of the
 * configuration (SRQ-RAT-160). The model of a marking is checked against the models that
 * quotapus serves (SRQ-RAT-158).
 */

/** The schema of the batch marking, as the tools name it. */
export const BATCH_ARGUMENT_SCHEMA = {
  type: "object",
  properties: {
    model: {
      type: "string",
      description:
        "The quotapus model that runs the batch task. Without it the rules of the configuration choose the model.",
    },
    roomEstimate: {
      type: "number",
      description: "The share of the weekly window the batch task is expected to use (0 < x <= 1).",
    },
  },
  required: ["roomEstimate"],
  additionalProperties: false,
}

/**
 * Read the batch marking out of the arguments of a call.
 *
 * @param args the arguments of the call - the marking is in `batch`.
 * @param options the project of the task - the rule of the configuration that names it.
 * @returns the outcome of the reading, or undefined when the call names no marking.
 */
export async function readBatchMarkingArgument(
  args: { batch?: unknown },
  options?: { project?: string },
): Promise<BatchMarkingRead | undefined> {
  const value = args.batch
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      detail: "The batch marking of a task names the quotapus model and its room estimate.",
    }
  }
  const marking = value as Record<string, unknown>
  const named = marking.model
  if (named !== undefined && typeof named !== "string") {
    return { ok: false, detail: "The model of a batch marking is the name of a model." }
  }

  const env = process.env
  let batch: BatchConfig | undefined
  try {
    batch = loadConfig(env).batch
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }

  const model =
    named !== undefined
      ? { ok: true as const, model: named }
      : chooseBatchModel(options?.project, batch, configPath(env))
  if (!model.ok) return { ok: false, detail: model.detail }

  const read = readBatchMarking(model.model, marking.roomEstimate)
  if (!read.ok) return read

  const check = await checkBatchModel(
    read.marking.model,
    () => readServedModels(),
    () => servedModelsOfQuotapus(env),
  )
  if (!check.ok) {
    return check.warning
      ? { ok: false, detail: check.detail, warning: check.warning }
      : { ok: false, detail: check.detail }
  }
  return check.warning
    ? { ok: true, marking: read.marking, warning: check.warning }
    : { ok: true, marking: read.marking }
}
