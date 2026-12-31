import type { WorkEngine } from "../core/work-engine.js"
import type { TaskFocusStepInput } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import { strFlag } from "./args.js"
import { printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { failedRefusal, refusalMessage, usageRefusal, warningMessage } from "../logging/refusal-message.js"
import { TASK_REFUSED, TASK_WARNED } from "../logging/events.js"

/** What `task focus-step` needs. */
export interface TaskFocusStepDeps {
  engine: WorkEngine
  session: string
}

/**
 * Parse `--task-focus '<json>'` from CLI flags.
 *
 * Returns `{ provided: false }` when the flag was omitted, `{ provided: true, ok: true, steps }`
 * on valid JSON, or `{ provided: true, ok: false, error }` when the flag is not valid JSON.
 */
export function readTaskFocusFlag(
  flags: Record<string, string | boolean>,
): { provided: false } | { provided: true; ok: true; steps: readonly TaskFocusStepInput[] } | { provided: true; ok: false; error: string } {
  if (flags["task-focus"] === undefined) return { provided: false }
  const raw = strFlag(flags, "task-focus")
  if (!raw) {
    return {
      provided: true,
      ok: false,
      error: refusalMessage({
        verdict: "REFUSED: --task-focus needs a JSON array of focus steps.",
        cause: 'Pass JSON like --task-focus \'[{"label":"Explore","profile":"explore"}]\'.',
      }),
    }
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    return { provided: true, ok: true, steps: parsed as readonly TaskFocusStepInput[] }
  } catch (err) {
    return {
      provided: true,
      ok: false,
      error: refusalMessage({
        verdict: "REFUSED: --task-focus is not valid JSON.",
        cause: err instanceof Error ? err.message : String(err),
      }),
    }
  }
}

/** Conclude or skip the active focus step of a task in strict declared order. */
export async function runTaskFocusStep(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskFocusStepDeps,
): Promise<number> {
  const action = strFlag(flags, "action")
  if (!id || (action !== "conclude" && action !== "skip")) {
    reportRefusal(
      usageRefusal(
        "task focus-step",
        'rattorney task focus-step <id> --action conclude|skip [--step <1-based>] [--evidence "<text>"] [--reason "<text>"]',
      ),
      TASK_REFUSED,
    )
    return 2
  }
  const stepRaw = strFlag(flags, "step")
  let step: number | undefined
  if (stepRaw !== undefined) {
    const parsed = Number(stepRaw)
    if (!Number.isInteger(parsed)) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: rattorney task focus-step needs a 1-based step number.",
          cause: `--step must be a 1-based integer, but "${stepRaw}" is not one.`,
        }),
        TASK_REFUSED,
      )
      return 2
    }
    step = parsed
  }
  const evidence = strFlag(flags, "evidence")
  const reason = strFlag(flags, "reason")
  const res = await deps.engine.updateFocusStep({
    taskId: id,
    action,
    ...(step !== undefined ? { step } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(reason !== undefined ? { reason } : {}),
    sessionId: deps.session,
  })
  if (!res.ok || !res.value) {
    reportRefusal(
      failedRefusal(
        `updating the focus step of the task ${id}`,
        res.detail ?? "The store did not accept the focus step update.",
      ),
      TASK_REFUSED,
    )
    return 1
  }
  if (res.warning) {
    reportWarning(warningMessage("the task focus", res.warning), TASK_WARNED)
  }
  const missingFields =
    res.missingRequiredCapabilities && res.missingRequiredCapabilities.length > 0
      ? {
          missingRequiredCapabilities: res.missingRequiredCapabilities,
          ...(res.reassignmentHint ? { reassignmentHint: res.reassignmentHint } : {}),
        }
      : {}
  printResult(JSON.stringify({ ...summarizeTask(res.value), ...missingFields }, null, 2))
  return 0
}
