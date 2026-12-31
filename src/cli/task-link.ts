import { taskPlan } from "../core/context-plans.js"
import { TASK_LINK_KINDS, TASK_LINK_STATES } from "../core/task-links.js"
import type { WorkEngine } from "../core/work-engine.js"
import { summarizeTask } from "../core/work-summary.js"
import { TASK_REFUSED } from "../logging/events.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { reportRefusal } from "../logging/output.js"
import { failedRefusal, missingFlagRefusal, usageRefusal } from "../logging/refusal-message.js"
import { boolFlag, strFlag } from "./args.js"
import { printJsonWithMarks } from "./context-output.js"

/** What `rattorney task link <set|remove>` needs. */
export interface TaskLinkDeps {
  readonly engine: WorkEngine
  readonly session: string
}

/**
 * Upsert or remove a generic external link on a task (`SRQ-RAT-229`).
 *
 * `rattorney task link set <id> --key <key> --kind <kind> --label "<label>" --url <url> [--state <state>]`
 * `rattorney task link remove <id> --key <key>`
 */
export async function runTaskLink(
  action: string | undefined,
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskLinkDeps,
): Promise<number> {
  if (action !== "set" && action !== "remove") {
    reportRefusal(
      usageRefusal(
        "task link",
        `rattorney task link <set|remove> <id> --key <key> [--kind ${TASK_LINK_KINDS.join("|")} --label "<label>" --url <http(s)-url> [--state ${TASK_LINK_STATES.join("|")}]]`,
      ),
      TASK_REFUSED,
    )
    return 2
  }
  if (!id) {
    reportRefusal(
      usageRefusal(
        `task link ${action}`,
        action === "set"
          ? `rattorney task link set <id> --key <key> --kind ${TASK_LINK_KINDS.join("|")} --label "<label>" --url <http(s)-url> [--state ${TASK_LINK_STATES.join("|")}]`
          : "rattorney task link remove <id> --key <key>",
      ),
      TASK_REFUSED,
    )
    return 2
  }
  const key = strFlag(flags, "key")
  if (!key) {
    reportRefusal(
      missingFlagRefusal(
        `task link ${action}`,
        "--key <key>",
        "Name the stable short link key (for example pr-42 or review-17).",
        `rattorney task link ${action} ${id} --key pr-42`,
      ),
      TASK_REFUSED,
    )
    return 2
  }
  const force = boolFlag(flags, "force")
  const opts = {
    sessionId: deps.session,
    ...(force ? { force: true } : {}),
  }

  if (action === "remove") {
    const res = await deps.engine.removeTaskLink(id, key, opts)
    if (!res.ok || !res.value) {
      if (res.violations?.length) reportInputRefusals(res.violations)
      reportRefusal(
        failedRefusal(`removing external link "${key}" from task ${id}`, res.detail ?? "The store did not accept the link removal."),
        TASK_REFUSED,
      )
      return 1
    }
    printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
    return 0
  }

  const kind = strFlag(flags, "kind")
  const label = strFlag(flags, "label")
  const url = strFlag(flags, "url")
  const state = strFlag(flags, "state")
  const res = await deps.engine.upsertTaskLink(
    id,
    {
      key,
      kind,
      label,
      url,
      ...(state !== undefined ? { state } : {}),
    },
    opts,
  )
  if (!res.ok || !res.value) {
    if (res.violations?.length) reportInputRefusals(res.violations)
    reportRefusal(
      failedRefusal(`setting external link "${key}" on task ${id}`, res.detail ?? "The store did not accept the link."),
      TASK_REFUSED,
    )
    return 1
  }
  printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
  return 0
}
