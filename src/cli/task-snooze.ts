import { taskPlan } from "../core/context-plans.js"
import type { WorkEngine } from "../core/work-engine.js"
import { summarizeTask } from "../core/work-summary.js"
import { TASK_REFUSED } from "../logging/events.js"
import { reportRefusal } from "../logging/output.js"
import { failedRefusal, missingFlagRefusal, refusalMessage, usageRefusal } from "../logging/refusal-message.js"
import { boolFlag, strFlag } from "./args.js"
import { printJsonWithMarks } from "./context-output.js"

/** What `rattorney task snooze` needs. */
export interface TaskSnoozeDeps {
  readonly engine: WorkEngine
  readonly session: string
}

/**
 * Snooze (or clear snooze on) a waiting task carrying a wake-up trigger (`SRQ-RAT-196`).
 *
 * Stores `wakeUp.snoozedUntil` directly on the task record so the snooze replicates across
 * machines and suppresses rizzstructions nudges until that UTC calendar date.
 */
export async function runTaskSnooze(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskSnoozeDeps,
): Promise<number> {
  if (!id) {
    reportRefusal(
      usageRefusal("task snooze", "rattorney task snooze <id> (--until <YYYY-MM-DD> | --clear)"),
      TASK_REFUSED,
    )
    return 2
  }
  const clear = boolFlag(flags, "clear")
  const hasUntil = flags.until !== undefined
  if (clear && hasUntil) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: rattorney task snooze needs either --until <YYYY-MM-DD> or --clear.",
        cause: "Both --until and --clear were passed at once.",
      }),
      TASK_REFUSED,
    )
    return 2
  }
  if (!clear && !hasUntil) {
    reportRefusal(
      missingFlagRefusal(
        "task snooze",
        "--until <YYYY-MM-DD> or --clear",
        "Name the UTC calendar date to snooze until, or pass --clear to unsnooze.",
        `rattorney task snooze ${id} --until 2027-01-15`,
      ),
      TASK_REFUSED,
    )
    return 2
  }
  const until = strFlag(flags, "until")
  if (!clear && (until === undefined || !until.trim())) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: rattorney task snooze needs a YYYY-MM-DD date for --until.",
        cause: 'Pass an ISO calendar date such as `--until 2027-01-15`.',
      }),
      TASK_REFUSED,
    )
    return 2
  }
  const res = await deps.engine.snoozeTask({
    taskId: id,
    ...(clear ? { clear: true } : { until: until!.trim() }),
    sessionId: deps.session,
  })
  if (!res.ok || !res.value) {
    reportRefusal(
      failedRefusal(`snoozing the task ${id}`, res.detail ?? "The store did not accept the snooze."),
      TASK_REFUSED,
    )
    return 1
  }
  printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
  return 0
}
