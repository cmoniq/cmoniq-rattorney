import type { WorkEngine } from "../core/work-engine.js"
import type { Store } from "../store/types.js"
import { supersedeAttempt } from "./task-supersede-attempt.js"
import { confirmTaskDelivery } from "./task-confirm-delivery.js"
import { listFlag, strFlag } from "./args.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { usageRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

const RECORD_MERGE_USAGE =
  "rattorney task record-merge <id> --commits <sha1,sha2,...> [--landed-sha <sha>] [--pr <n>] [--branch <name>] [--head-sha <sha>] [--session <id>]"

export async function runTaskDelivery(
  engine: WorkEngine, id: string | undefined, flags: Record<string, string | boolean>, session: string,
): Promise<number> {
  const attempt = Number(strFlag(flags, "attempt"))
  let delivery
  try {
    delivery = JSON.parse(strFlag(flags, "record") ?? "")
  } catch {
    reportRefusal("Invalid delivery JSON.", TASK_REFUSED)
    return 2
  }
  if (!id || !session || !Number.isSafeInteger(attempt) || attempt < 1) {
    reportRefusal(usageRefusal("task delivery", "rattorney task delivery <id> --session <id> --attempt <n> --record <json>"), TASK_REFUSED)
    return 2
  }
  const result = await engine.updateTask(id, { delivery }, { sessionId: session, attempt })
  if (!result.ok) {
    reportRefusal(result.detail ?? "Delivery checkpoint refused.", TASK_REFUSED)
    return 1
  }
  printResult(JSON.stringify(result.value?.delivery))
  return 0
}

/** Record ordered oldest-first base-branch commits of a merged pull request (`SRQ-RAT-205`). */
export async function runTaskRecordMerge(
  engine: WorkEngine, id: string | undefined, flags: Record<string, string | boolean>, session: string,
): Promise<number> {
  const rawCommits = strFlag(flags, "commits")
  if (!id || rawCommits === undefined) {
    reportRefusal(usageRefusal("task record-merge", RECORD_MERGE_USAGE), TASK_REFUSED)
    return 2
  }
  const commits = listFlag(flags, "commits")
  const landedSha = strFlag(flags, "landed-sha")
  const branch = strFlag(flags, "branch")
  const worktree = strFlag(flags, "worktree")
  const headSha = strFlag(flags, "head-sha")
  const rawPr = strFlag(flags, "pr")
  let prNumber: number | undefined
  if (rawPr !== undefined) {
    const parsed = Number(rawPr)
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      reportRefusal(`--pr must be a positive integer, got ${JSON.stringify(rawPr)}.`, TASK_REFUSED)
      return 2
    }
    prNumber = parsed
  }
  const result = await engine.recordMergedDelivery({
    taskId: id,
    landedCommits: commits,
    ...(landedSha !== undefined ? { landedSha } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    sessionId: session,
  })
  if (!result.ok) {
    reportRefusal(result.detail ?? "Merged pull request delivery refused.", TASK_REFUSED)
    return 1
  }
  printResult(JSON.stringify(result.value?.delivery))
  return 0
}

/** The subcommands of `rattorney task` that review or move the delivery of a task; undefined for any other. */
export async function runDeliverySubcommand(
  sub: string, store: Store, engine: WorkEngine, id: string | undefined, flags: Record<string, string | boolean>, session: string,
): Promise<number | undefined> {
  if (sub === "supersede-attempt") return supersedeAttempt(store, id, flags, session)
  if (sub === "delivery") return runTaskDelivery(engine, id, flags, session)
  if (sub === "confirm-delivery") return confirmTaskDelivery(store, id, flags, session)
  if (sub === "record-merge") return runTaskRecordMerge(engine, id, flags, session)
  return undefined
}
