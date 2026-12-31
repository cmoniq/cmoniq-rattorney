import { openHoldsForTask } from "../core/request-holds.js"
import { validateTaskHandoffInput } from "../core/task-handoff.js"
import type { WorkEngine } from "../core/work-engine.js"
import type { TaskStatus } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import type { Store } from "../store/types.js"
import { TASK_REFUSED } from "../logging/events.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { printResult, reportRefusal } from "../logging/output.js"
import {
  failedRefusal,
  refusalMessage,
  unknownValueRefusal,
  usageRefusal,
} from "../logging/refusal-message.js"
import { boolFlag, strFlag } from "./args.js"

const HANDOFF_USAGE =
  'rattorney task handoff <id> --to agent|human --summary "<text>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note "<md>"] [--status open|backlog|blocked] [--session <id>] [--force]'
const HANDOFF_TARGET_STATUSES: readonly ("open" | "backlog" | "blocked")[] = [
  "open",
  "backlog",
  "blocked",
]

export interface TaskHandoffDeps {
  readonly engine: WorkEngine
  readonly store: Store
  readonly resolvedSession?: string
}

/**
 * Record a structured handoff atomically (with handoff note and claim release when claimed,
 * `SRQ-RAT-210`).
 */
export async function runTaskHandoff(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskHandoffDeps,
): Promise<number> {
  if (!id) {
    reportRefusal(usageRefusal("task handoff", HANDOFF_USAGE), TASK_REFUSED)
    return 2
  }
  const hasTo = flags.to !== undefined
  const hasSummary = flags.summary !== undefined
  if (!hasTo && !hasSummary) {
    reportRefusal(usageRefusal("task handoff", HANDOFF_USAGE), TASK_REFUSED)
    return 2
  }

  const candidate: Record<string, unknown> = {
    ...(hasTo ? { to: strFlag(flags, "to") ?? "" } : {}),
    ...(hasSummary ? { summary: strFlag(flags, "summary") ?? "" } : {}),
    ...(flags.host !== undefined ? { host: strFlag(flags, "host") ?? "" } : {}),
    ...(flags.after !== undefined ? { after: strFlag(flags, "after") ?? "" } : {}),
  }
  const checked = validateTaskHandoffInput(candidate)
  if (!checked.ok) {
    reportInputRefusals(checked.violations)
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the structured handoff is invalid.",
        cause: checked.detail,
        wayOut: `  ${HANDOFF_USAGE}`,
      }),
      TASK_REFUSED,
    )
    return 2
  }

  let note: string | undefined
  if (flags.note !== undefined) {
    const rawNote = strFlag(flags, "note")
    if (rawNote === undefined || rawNote.trim().length === 0) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: --note requires a non-empty string.",
          cause: "Pass Markdown context with --note \"<md>\" or omit --note to use --summary.",
        }),
        TASK_REFUSED,
      )
      return 2
    }
    note = rawNote
  }

  let status: TaskStatus | undefined
  if (flags.status !== undefined) {
    const rawStatus = strFlag(flags, "status")?.trim() ?? ""
    if (!(HANDOFF_TARGET_STATUSES as readonly string[]).includes(rawStatus)) {
      reportRefusal(
        unknownValueRefusal("handoff target status", rawStatus || "(empty)", [...HANDOFF_TARGET_STATUSES]),
        TASK_REFUSED,
      )
      return 2
    }
    status = rawStatus as TaskStatus
  }

  const force = boolFlag(flags, "force")
  const res = await deps.engine.handoffTask({
    taskId: id,
    ...(deps.resolvedSession ? { sessionId: deps.resolvedSession } : {}),
    force,
    handoff: checked.value,
    ...(note !== undefined ? { note } : {}),
    ...(status !== undefined ? { status } : {}),
  })
  if (res.violations?.length) reportInputRefusals(res.violations)
  if (!res.ok || !res.value) {
    reportRefusal(
      failedRefusal(`handing off the task ${id}`, res.detail ?? "The store did not record the handoff."),
      TASK_REFUSED,
    )
    return 1
  }
  const openHolds = await openHoldsForTask(deps.store, res.value)
  printResult(
    JSON.stringify(
      {
        ...summarizeTask(res.value),
        ...(openHolds.length > 0 ? { openHolds } : {}),
        ...(res.concludedStaleRequests?.length ? { concludedStaleRequests: res.concludedStaleRequests } : {}),
        ...(res.openLinkedRequests?.length ? { openLinkedRequests: res.openLinkedRequests } : {}),
      },
      null,
      2,
    ),
  )
  return 0
}
