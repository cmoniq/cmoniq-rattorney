import { taskPlan } from "../core/context-plans.js"
import { readRoomPlan } from "../core/room-plan.js"
import { resolveTaskId } from "../core/task-short-id.js"
import type { RoomPlanBatchEntry, WorkEngine } from "../core/work-engine.js"
import { summarizeTask } from "../core/work-summary.js"
import type { Store } from "../store/types.js"
import { boolFlag, readStdin, strFlag } from "./args.js"
import { printJsonWithMarks } from "./context-output.js"
import { printResult, reportRefusal, causeOf } from "../logging/output.js"
import { usageRefusal, failedRefusal, missingFlagRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

/** The dependencies of the command that writes the room plan. */
export interface TaskPlanDeps {
  engine: WorkEngine
  /** Optional store for resolving short task IDs inside `--batch` payloads. */
  store?: Store
  /** The session that owns the write. */
  session: string
}

const SINGLE_USAGE =
  "rattorney task plan <id> --json '{\"kind\":\"windows\",\"windows\":[{\"start\":\"<iso>\",\"end\":\"<iso>\"}]}'"
const BATCH_USAGE =
  "rattorney task plan --batch [--json '[{\"id\":\"<task-id>\",\"plan\":{...}}]']  (or pass JSON array on stdin)"

/**
 * Write the room plan of one batch task, or a batch of tasks with `--batch`.
 *
 * quotapus is the one that knows the room left in the subscription, so it is the one that
 * writes the plan; the plan decides whether the batch task may be worked on now
 * (SRQ-RAT-145). The command lives on its own because the plan is the one thing of a
 * batch task that no other caller writes.
 */
export async function runTaskPlan(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskPlanDeps,
): Promise<number> {
  if (boolFlag(flags, "batch")) {
    return await runTaskPlanBatch(id, flags, deps)
  }
  if (!id) {
    reportRefusal(usageRefusal("task plan", SINGLE_USAGE), TASK_REFUSED)
    return 2
  }
  const json = strFlag(flags, "json")
  if (!json) {
    reportRefusal(
      missingFlagRefusal(
        "task plan",
        "--json '<room plan>'",
        "The command was called without the room plan it writes.",
        `  ${SINGLE_USAGE}`,
      ),
      TASK_REFUSED,
    )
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

/** Write a batch of `{ id, plan }` room-plan updates in one process and one bulk store call. */
async function runTaskPlanBatch(
  positionalId: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskPlanDeps,
): Promise<number> {
  if (positionalId) {
    reportRefusal(
      usageRefusal("task plan --batch", `Cannot combine positional id "${positionalId}" with --batch.\n  ${BATCH_USAGE}`),
      TASK_REFUSED,
    )
    return 2
  }
  const rawText = strFlag(flags, "json") ?? readStdin()
  if (!rawText || rawText.trim().length === 0) {
    reportRefusal(
      missingFlagRefusal(
        "task plan --batch",
        "--json '<array>' or stdin",
        "The command was called without the JSON array of room plans.",
        `  ${BATCH_USAGE}`,
      ),
      TASK_REFUSED,
    )
    return 2
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    reportRefusal(
      failedRefusal("reading the batch room plans", `The input is not JSON: ${err instanceof Error ? err.message : String(err)}`),
      TASK_REFUSED,
      causeOf(err),
    )
    return 2
  }
  if (!Array.isArray(parsed)) {
    reportRefusal(
      failedRefusal("reading the batch room plans", "Expected a JSON array of { id, plan } objects."),
      TASK_REFUSED,
    )
    return 2
  }
  const entries: RoomPlanBatchEntry[] = []
  const seen = new Set<string>()
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i] as { id?: unknown; plan?: unknown } | null
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
      reportRefusal(
        failedRefusal("reading the batch room plans", `Entry ${i} must be an object with a non-empty string "id".`),
        TASK_REFUSED,
      )
      return 2
    }
    const plan = readRoomPlan(item.plan)
    if (!plan.ok) {
      reportRefusal(
        failedRefusal("reading the batch room plans", `Entry ${i} (${item.id}): ${plan.detail}`),
        TASK_REFUSED,
      )
      return 2
    }
    let resolvedId = item.id.trim()
    if (deps.store && !resolvedId.startsWith("task:")) {
      try {
        resolvedId = await resolveTaskId(deps.store, resolvedId)
      } catch (err) {
        reportRefusal(
          failedRefusal("resolving batch task id", err instanceof Error ? err.message : String(err)),
          TASK_REFUSED,
          causeOf(err),
        )
        return 1
      }
    }
    if (seen.has(resolvedId)) {
      reportRefusal(
        failedRefusal("reading the batch room plans", `Duplicate task id "${resolvedId}" at entry ${i}.`),
        TASK_REFUSED,
      )
      return 2
    }
    seen.add(resolvedId)
    entries.push({ id: resolvedId, plan: plan.plan })
  }

  const res = await deps.engine.setRoomPlans(entries, { sessionId: deps.session })
  printResult(
    JSON.stringify({
      written: res.written.map((task) => task.id),
      failed: res.failed,
    }),
  )
  return res.failed.length > 0 ? 1 : 0
}
