import { configPath, loadConfig } from "../charter/config.js"
import type { BatchConfig } from "../charter/types.js"
import { readServedModels, servedModelsOfQuotapus } from "../core/quotapus-models.js"
import {
  checkBatchModel,
  chooseBatchModel,
  readBatchMarking,
  type BatchMarkingRead,
} from "../core/work-batch.js"
import { reportWarning } from "../logging/output.js"
import { warningMessage } from "../logging/refusal-message.js"
import { TASK_WARNED } from "../logging/events.js"
import { strFlag } from "./args.js"

/**
 * Report the warning of a batch marking on stderr.
 *
 * The warning says what the check could not do (SRQ-RAT-158): the task is marked anyway,
 * and the reader of the command sees that the model was not checked against quotapus
 * itself.
 *
 * @param warning the warning of the marking.
 */
export function reportBatchWarning(warning: string): void {
  reportWarning(warningMessage("the model of the batch task", warning), TASK_WARNED)
}

/**
 * The batch marking of the command line.
 *
 * The command line names the model and the room estimate in two flags, the tools name them
 * in one object. The rules of the marking live in the core, so every surface refuses the
 * same markings - a batch task is the same thing wherever it is marked.
 *
 * The model of a marking that names none is chosen by the rules of the configuration
 * (SRQ-RAT-160), and the model of a marking is checked against the models that quotapus
 * serves (SRQ-RAT-158): quotapus answers first, the registry of the tools is the fallback.
 *
 * @param flags the flags of the command.
 * @param options the project of the task - the rule of the configuration that names it.
 * @returns the outcome of the reading, or undefined when the command names no marking.
 */
export async function readBatchFlags(
  flags: Record<string, string | boolean>,
  options?: { project?: string },
): Promise<BatchMarkingRead | undefined> {
  const model = strFlag(flags, "batch-model")
  const estimate = strFlag(flags, "room-estimate")
  if (model === undefined && estimate === undefined) return undefined

  const env = process.env
  let batch: BatchConfig | undefined
  try {
    batch = loadConfig(env).batch
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }

  const named =
    model !== undefined ? { ok: true as const, model } : chooseBatchModel(options?.project, batch, configPath(env))
  if (!named.ok) return { ok: false, detail: named.detail }

  const read = readBatchMarking(named.model, estimate === undefined ? undefined : Number(estimate))
  if (!read.ok) return read

  const check = await checkBatchModel(
    read.marking.model,
    () => readServedModels(),
    () => servedModelsOfQuotapus(env),
  )
  if (!check.ok) {
    return check.warning ? { ok: false, detail: check.detail, warning: check.warning } : { ok: false, detail: check.detail }
  }
  return check.warning ? { ok: true, marking: read.marking, warning: check.warning } : { ok: true, marking: read.marking }
}
