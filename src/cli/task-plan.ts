import { taskPlan } from "../core/context-plans.js"
import { readRoomPlan } from "../core/room-plan.js"
import type { WorkEngine } from "../core/work-engine.js"
import { summarizeTask } from "../core/work-summary.js"
import { strFlag } from "./args.js"
import { printJsonWithMarks } from "./context-output.js"
import { reportRefusal, causeOf } from "../logging/output.js"
import { usageRefusal, failedRefusal, missingFlagRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

/** The dependencies of the command that writes the room plan. */
export interface TaskPlanDeps {
  engine: WorkEngine
  /** The session that owns the write. */
  session: string
}

/**
 * Write the room plan of a batch task.
 *
 * quotapus is the one that knows the room left in the subscription, so it is the one that
 * writes the plan; the plan decides whether the batch task may be worked on now
 * (SRQ-RAT-145). The command lives on its own because the plan is the one thing of a
 * batch task that no other caller writes.
 *
 * @param id the task whose plan is written.
 * @param flags the flags of the command - the plan is in `--json`.
 * @param deps the engine and the session.
 */
export async function runTaskPlan(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskPlanDeps,
): Promise<number> {
  if (!id) {
    reportRefusal(usageRefusal("task plan", "rattorney task plan <id> --json '{\"kind\":\"windows\",\"windows\":[{\"start\":\"<iso>\",\"end\":\"<iso>\"}]}'"), TASK_REFUSED)
    return 2
  }
  const json = strFlag(flags, "json")
  if (!json) {
    reportRefusal(
      missingFlagRefusal("task plan", "--json '<room plan>'", "The command was called without the room plan it writes.", "  rattorney task plan <id> --json '{\"kind\":\"windows\",\"windows\":[{\"start\":\"<iso>\",\"end\":\"<iso>\"}]}'"), TASK_REFUSED)
    return 2
  }
  let written: unknown
  try {
    written = JSON.parse(json)
  } catch (err) {
    reportRefusal(
      failedRefusal("reading the room plan", `The plan is not JSON: ${err instanceof Error ? err.message : String(err)}`),
      TASK_REFUSED,
      causeOf(err),
    )
    return 2
  }
  const plan = readRoomPlan(written)
  if (!plan.ok) {
    reportRefusal(failedRefusal("reading the room plan", plan.detail), TASK_REFUSED)
    return 2
  }
  const res = await deps.engine.setRoomPlan(id, plan.plan, { sessionId: deps.session })
  if (!res.ok || !res.value) {
    reportRefusal(failedRefusal(`writing the room plan of the task ${id}`, res.detail ?? "The store did not accept the plan."), TASK_REFUSED)
    return 1
  }
  printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
  return 0
}
