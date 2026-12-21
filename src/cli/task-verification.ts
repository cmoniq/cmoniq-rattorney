import type { WorkEngine } from "../core/work-engine.js"
import type { VerificationStatus } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import { strFlag } from "./args.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { usageRefusal, failedRefusal, refusalMessage } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

/**
 * The two commands that write into the "done when" checklist of a task.
 *
 * `task verify` records the state of a check, `task rename-check` gives a check another
 * text. The checklist is addressed by the 1-based index of the check or by its exact
 * text - a checklist has no synthetic ids, so the text is the name of the item.
 */

/** The states a check may have. */
const VERIFICATION_STATUSES: VerificationStatus[] = ["pending", "passed", "failed", "skipped"]

/** What the commands of this module need. */
export interface VerificationCommandDeps {
  engine: WorkEngine
  /** The session that owns a claim; the writes are fenced by it. */
  session: string
}

/**
 * The check a command addresses, read from the flags.
 *
 * The check is named by its index or by its text - never by both and never by neither.
 */
function readTarget(
  flags: Record<string, string | boolean>,
): { index?: number; check?: string } | { error: string } {
  const indexRaw = strFlag(flags, "index")
  const check = strFlag(flags, "check")
  if ((indexRaw === undefined) === (check === undefined)) {
    return {
      error: refusalMessage({
        verdict: "REFUSED: rattorney task verify needs one verification item.",
        cause: "Name the verification item by --index or by --check, not by both and not by neither.",
      }),
    }
  }
  if (indexRaw === undefined) return { check }
  const index = Number(indexRaw)
  if (!Number.isInteger(index)) {
    return {
      error: refusalMessage({
        verdict: "REFUSED: rattorney task verify needs a 1-based index.",
        cause: `--index must be a 1-based integer, but "${indexRaw}" is not one.`,
      }),
    }
  }
  return { index }
}

/** Record the state of a check - the check keeps its text. */
export async function runTaskVerify(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: VerificationCommandDeps,
): Promise<number> {
  const status = strFlag(flags, "status") as VerificationStatus | undefined
  if (!id || !status || !VERIFICATION_STATUSES.includes(status)) {
    reportRefusal(usageRefusal("task verify", "rattorney task verify <id> (--index <1-based> | --check \"<exact>\") --status passed|failed|skipped|pending [--comment \"...\"]"), TASK_REFUSED)
    return 2
  }
  const target = readTarget(flags)
  if ("error" in target) {
    reportRefusal(target.error, TASK_REFUSED)
    return 2
  }
  const comment = strFlag(flags, "comment")
  const res = await deps.engine.updateVerification({
    taskId: id,
    revision: strFlag(flags, "revision"),
    ...(target.index !== undefined ? { index: target.index } : {}),
    ...(target.check !== undefined ? { check: target.check } : {}),
    status,
    ...(comment !== undefined ? { comment } : {}),
    sessionId: deps.session,
  })
  if (!res.ok || !res.value) {
    reportRefusal(failedRefusal(`updating the verification item of the task ${id}`, res.detail ?? "The store did not accept the check."), TASK_REFUSED)
    return 1
  }
  printResult(JSON.stringify(summarizeTask(res.value), null, 2))
  return 0
}

/**
 * Give a check another text.
 *
 * The rename touches nothing else: the state of the check, its comment, the notes of the
 * task and its body stay as they are. A new text that another check of the task already
 * carries is refused - two items with one name cannot be told apart.
 */
export async function runTaskRenameCheck(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: VerificationCommandDeps,
): Promise<number> {
  const newCheck = strFlag(flags, "new-check")
  if (!id || newCheck === undefined) {
    reportRefusal(usageRefusal("task rename-check", "rattorney task rename-check <id> (--index <1-based> | --check \"<exact>\") --new-check \"<new text>\""), TASK_REFUSED)
    return 2
  }
  const target = readTarget(flags)
  if ("error" in target) {
    reportRefusal(target.error, TASK_REFUSED)
    return 2
  }
  const res = await deps.engine.renameVerification({
    taskId: id,
    ...(target.index !== undefined ? { index: target.index } : {}),
    ...(target.check !== undefined ? { check: target.check } : {}),
    newCheck,
    sessionId: deps.session,
  })
  if (!res.ok || !res.value) {
    reportRefusal(failedRefusal(`renaming the verification item of the task ${id}`, res.detail ?? "The store did not accept the new text."), TASK_REFUSED)
    return 1
  }
  printResult(JSON.stringify(summarizeTask(res.value), null, 2))
  return 0
}
