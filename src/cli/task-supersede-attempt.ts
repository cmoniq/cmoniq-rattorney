import type { Store } from "../store/types.js"
import { writeTask } from "../core/work-store.js"
import { isTerminalStatus } from "../core/work-model.js"
import { checkFence } from "../core/work-outcome.js"
import { replacementBlocker } from "../core/task-revision.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { TASK_REFUSED } from "../logging/events.js"
import { strFlag } from "./args.js"

export async function supersedeAttempt(
  store: Store, id: string | undefined, flags: Record<string, string | boolean>, sessionId: string,
): Promise<number> {
  const refuse = (message: string) => {
    reportRefusal(message, TASK_REFUSED)
    return 1
  }
  const stored = id && await store.getTask(id)
  if (!stored || isTerminalStatus(stored.value.status)) return refuse("Name an unfinished task.")
  const task = stored.value
  const pair = {
    commit: strFlag(flags, "commit") ?? "", replacement: strFlag(flags, "by") ?? "",
    reason: strFlag(flags, "reason")?.trim() ?? "", sessionId, at: new Date().toISOString(),
  }
  const problem = checkFence(task, { sessionId }, Date.now()) ?? replacementBlocker(task, pair)
  if (problem) return refuse(problem)
  const previous = task.supersededAttempts ?? []
  const existing = previous.find(p => p.commit === pair.commit)
  if (existing) {
    if (existing.replacement !== pair.replacement) return refuse("This attempt already has a different replacement.")
    printResult(JSON.stringify(existing))
    return 0
  }
  const result = await writeTask(store, {
    ...task, supersededAttempts: [...previous, pair], updatedAt: pair.at,
  }, stored.rev, { before: task, sessionId })
  if (!result.ok) return refuse(result.detail ?? "Failed to record replacement.")
  printResult(JSON.stringify(pair))
  return 0
}
