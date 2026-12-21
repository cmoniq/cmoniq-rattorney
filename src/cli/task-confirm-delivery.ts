import type { Store } from "../store/types.js"
import { writeTask } from "../core/work-store.js"
import { confirmDelivery, deliveryConfirmationRefusal } from "../core/task-delivery-confirmation.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { usageRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"
import { strFlag } from "./args.js"

const USAGE = "rattorney task confirm-delivery <id> --reason <text> --session <id>"

/** `rattorney task confirm-delivery`: confirm by hand that the post-landing steps of a landed task were repaired. */
export async function confirmTaskDelivery(
  store: Store, id: string | undefined, flags: Record<string, string | boolean>, sessionId: string,
): Promise<number> {
  if (!id) {
    reportRefusal(usageRefusal("task confirm-delivery", USAGE), TASK_REFUSED)
    return 2
  }
  const refuse = (message: string) => {
    reportRefusal(message, TASK_REFUSED)
    return 1
  }
  const stored = await store.getTask(id)
  if (!stored) return refuse(`No task ${id}. Find it with: rattorney task list`)
  const reason = strFlag(flags, "reason") ?? ""
  const problem = deliveryConfirmationRefusal(stored.value, reason, sessionId, Date.now())
  if (problem) return refuse(problem)
  const confirmed = confirmDelivery(stored.value, reason, sessionId, new Date().toISOString())
  const result = await writeTask(store, confirmed, stored.rev, { before: stored.value, sessionId })
  if (!result.ok) return refuse(result.detail ?? "Failed to record the confirmation of the delivery.")
  printResult(JSON.stringify(confirmed.delivery))
  return 0
}
