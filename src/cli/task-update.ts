import { readFileSync } from "node:fs"
import type { WorkEngine } from "../core/work-engine.js"
import { isTerminalStatus, UNFINISHED_STATUSES, type TaskStatus } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import { applyTaskUpdateArguments } from "../adapters/task-update-argument.js"
import { readCliHandoffFlags } from "../adapters/task-handoff-argument.js"
import { readCliWakeUpFlags } from "../adapters/task-wakeup-argument.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { createRequirementLookup } from "../adapters/requirement-lookup.js"
import type { TaskRequirementOptions } from "../adapters/task-create-argument.js"
import { taskPlan } from "../core/context-plans.js"
import { boolFlag, listFlag, readStdin, strFlag } from "./args.js"
import { readUpdateTagFlags } from "./tag-flags.js"
import { printJsonWithMarks } from "./context-output.js"
import { readBatchFlags, reportBatchWarning } from "./task-batch.js"
import { readTaskFocusFlag } from "./task-focus-step.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { reportRefusal, reportWarning } from "../logging/output.js"
import {
  usageRefusal,
  failedRefusal,
  missingFlagRefusal,
  refusalMessage,
  unknownValueRefusal,
  warningMessage,
} from "../logging/refusal-message.js"
import { TASK_REFUSED, TASK_WARNED } from "../logging/events.js"
import { claimHintOf } from "../core/task-reservation.js"
import type { Store } from "../store/types.js"

/**
 * The command that moves a task: another project, another chain, another status, other
 * predecessors.
 *
 * The predecessors of a task are the tasks that have to be closed before it is worked. They
 * are a set, not a sequence of steps: `--blocked-by` names the whole set, `--clear-blocked-by`
 * empties it. The engine keeps a cycle out of the graph and keeps the earlier version of the
 * task in its history.
 *
 * The flags of the command line are its own words; the write itself is the one the MCP tool
 * and the OpenCode tool use, so that a rule of an update is not written twice.
 */

/** The states a task is worked through - the ones `task update --status` may set. */
const UPDATABLE_TASK_STATUSES: readonly TaskStatus[] = UNFINISHED_STATUSES

/** What the command needs. */
export interface TaskUpdateDeps {
  engine: WorkEngine
  /** The store the tasks live in: the claim hint reads the conflicting tasks from it. */
  store: Store
  /** The session that owns a claim; the writes are fenced by it. */
  session: string
  /** Optional repeatable flags parsed by the CLI dispatcher. */
  multi?: Record<string, string[]>
}

/**
 * Read the `--status` flag of `task update`.
 *
 * The flag names a state a task is worked through. The two closing states are refused here:
 * closing a task is the work of `rattorney task close`, which checks the verification
 * checklist before it lets the task go.
 */
function readUpdateStatus(
  flags: Record<string, string | boolean>,
  id: string,
): { status?: TaskStatus; error?: string } {
  if (flags.status === undefined) return {}
  const raw = flags.status
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      error: refusalMessage({
        verdict: "REFUSED: rattorney task update needs a status it takes.",
        cause: `Name the status: ${UPDATABLE_TASK_STATUSES.map((s) => `--status ${s}`).join(", ")}.`,
      }),
    }
  }
  const status = raw.trim()
  if (isTerminalStatus(status as TaskStatus)) {
    return {
      error: refusalMessage({
        verdict: "REFUSED: rattorney task update cannot set the status of a closed task.",
        cause: `Task ${id} is closed with \`rattorney task close ${id}\` - closing checks the verification checklist.`,
      }),
    }
  }
  if (!UPDATABLE_TASK_STATUSES.includes(status as TaskStatus)) {
    return {
      error: unknownValueRefusal("status", status, [...UPDATABLE_TASK_STATUSES]),
    }
  }
  return { status: status as TaskStatus }
}

/**
 * The whole set of tasks that one pair of switches names.
 *
 * `--blocked-by` names the whole set of predecessors, `--clear-blocked-by` empties it, and
 * `--conflicts-with` and `--clear-conflicts-with` do the same for the conflicting tasks. Both
 * switches of a pair at once are two answers to one question, and they are refused. A list
 * without a usable id is a mistake: emptying the set has its own switch, so a list that carries
 * no id never slips in as one.
 *
 * Whether the tasks exist is not asked here: the engine holds that rule, so every interface -
 * the command line, the MCP tool, the OpenCode tool - refuses alike.
 */
function readTaskSet(
  flags: Record<string, string | boolean>,
  flag: "blocked-by" | "conflicts-with",
  noun: string,
): { ids?: string[]; error?: string } {
  const clear = boolFlag(flags, `clear-${flag}`)
  const named = flags[flag] !== undefined
  if (named && clear) {
    return {
      error: refusalMessage({
        verdict: `REFUSED: rattorney task update needs one way to change the ${noun}.`,
        cause: `--${flag} <id1,id2> sets them, --clear-${flag} removes them.`,
      }),
    }
  }
  if (clear) return { ids: [] }
  if (!named) return {}
  const ids = listFlag(flags, flag)
  if (ids.length === 0) {
    return {
      error: refusalMessage({
        verdict: `REFUSED: rattorney task update needs the ${noun} it sets.`,
        cause: `Name the ${noun}: --${flag} <id1,id2>.`,
      }),
    }
  }
  return { ids }
}

/**
 * The predecessors the caller saw.
 *
 * `--expect` names the set that the task carried before the caller decided on the change.
 * The write is refused when the task carries another set since - another session changed
 * the predecessors in the meantime, and writing over that change loses what it did.
 * `none` is the set of a task that waits for nothing.
 */
function readExpectedPredecessors(
  flags: Record<string, string | boolean>,
): { expectBlockedBy?: string[]; error?: string } {
  if (flags.expect === undefined) return {}
  const raw = flags.expect
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      error: refusalMessage({
        verdict: "REFUSED: rattorney task update needs the predecessors you expect.",
        cause: "Name the predecessors you expect: --expect <old1,old2> or --expect none.",
      }),
    }
  }
  if (raw.trim() === "none") return { expectBlockedBy: [] }
  const ids = listFlag(flags, "expect")
  if (ids.length === 0) {
    return {
      error: refusalMessage({
        verdict: "REFUSED: rattorney task update needs the predecessors you expect.",
        cause: "Name the predecessors you expect: --expect <old1,old2> or --expect none.",
      }),
    }
  }
  return { expectBlockedBy: ids }
}

/**
 * What the reader of the task arguments needs to know about the workspace.
 *
 * The ids of the requirements are resolved against the projects of the workspace, and the text
 * hashes of the requirement context come from reqcoon.
 */
function requirementOptionsOf(): TaskRequirementOptions {
  const root = process.cwd()
  return {
    projects: requirementProjectsFor(root),
    lookup: createRequirementLookup({ root }),
  }
}

/** Read an optional replacement task body from `--body-file`, `--stdin`, or `--body`. */
export function readOptionalBody(flags: Record<string, string | boolean>): string | undefined {
  const bodyFile = strFlag(flags, "body-file")
  if (bodyFile !== undefined) return readFileSync(bodyFile, "utf8")
  if (boolFlag(flags, "stdin")) return readStdin()
  return strFlag(flags, "body")
}

/** Move a task or update its title, body, chain, status, predecessors, batch marking, or focus. */
export async function runTaskUpdate(
  id: string | undefined,
  flags: Record<string, string | boolean>,
  deps: TaskUpdateDeps,
): Promise<number> {
  if (!id) {
    reportRefusal(usageRefusal("task update", "rattorney task update <id> [--title \"<title>\"] [--body \"<md>\" | --body-file <path> | --stdin] [--project <id>] [--chain <name> | --clear-chain] [--blocked-by <id1,id2> | --clear-blocked-by] [--conflicts-with <id1,id2> | --clear-conflicts-with] [--expect <old1,old2|none>] [--status backlog|open|ongoing|blocked] [--batch-model <model> --room-estimate <share>]"), TASK_REFUSED)
    return 2
  }
  const title = strFlag(flags, "title")
  const body = readOptionalBody(flags)
  const project = strFlag(flags, "project")
  const chain = strFlag(flags, "chain")
  const clearChain = boolFlag(flags, "clear-chain")
  const statusFlag = readUpdateStatus(flags, id)
  if (statusFlag.error) {
    reportRefusal(statusFlag.error, TASK_REFUSED)
    return 2
  }
  const status = statusFlag.status
  const predecessors = readTaskSet(flags, "blocked-by", "predecessors")
  const conflicts = readTaskSet(flags, "conflicts-with", "conflicting tasks")
  const setError = predecessors.error ?? conflicts.error
  if (setError) {
    reportRefusal(setError, TASK_REFUSED)
    return 2
  }
  const blockedBy = predecessors.ids
  const conflictsWith = conflicts.ids
  const expected = readExpectedPredecessors(flags)
  if (expected.error) {
    reportRefusal(expected.error, TASK_REFUSED)
    return 2
  }
  const expectBlockedBy = expected.expectBlockedBy
  if (chain !== undefined && clearChain) {
    reportRefusal(missingFlagRefusal("task update", "--chain <name> or --clear-chain", "The command was called without the chain it sets or removes."), TASK_REFUSED)
    return 2
  }
  if (expectBlockedBy !== undefined && blockedBy === undefined) {
    reportRefusal(
      missingFlagRefusal("task update", "--expect <old1,old2>", "--expect names the predecessors you saw: it belongs to --blocked-by or --clear-blocked-by."), TASK_REFUSED)
    return 2
  }
  // The project of the task decides the model of a marking that names none (SRQ-RAT-160):
  // it is the project the task moves to, or the project it belongs to.
  const current = await deps.engine.getTask(id)
  const batch = await readBatchFlags(flags, { project: project ?? current?.project })
  if (batch) {
    if (batch.warning) reportBatchWarning(batch.warning)
    if (!batch.ok) {
      reportRefusal(failedRefusal("reading the batch marking", batch.detail), TASK_REFUSED)
      return 2
    }
  }
  const taskFocusFlag = readTaskFocusFlag(flags)
  if (taskFocusFlag.provided && !taskFocusFlag.ok) {
    reportRefusal(taskFocusFlag.error, TASK_REFUSED)
    return 2
  }
  const wakeUpFlag = readCliWakeUpFlags(flags, { allowClear: true, existing: current?.wakeUp })
  if (wakeUpFlag.provided && !wakeUpFlag.ok) {
    reportRefusal(wakeUpFlag.error, TASK_REFUSED)
    return 2
  }
  const handoffFlag = readCliHandoffFlags(flags, { allowClear: true, existing: current?.handoff })
  if (handoffFlag.provided && !handoffFlag.ok) {
    if (handoffFlag.violations?.length) reportInputRefusals(handoffFlag.violations)
    reportRefusal(handoffFlag.error, TASK_REFUSED)
    return 2
  }
  const tagFlags = readUpdateTagFlags(flags, deps.multi ?? {}, "task update")
  if (!tagFlags.ok) {
    reportRefusal(tagFlags.error, TASK_REFUSED)
    return 2
  }
  const requirements = listFlag(flags, "requirements")
  if (
    title === undefined &&
    body === undefined &&
    project === undefined &&
    chain === undefined &&
    !clearChain &&
    status === undefined &&
    blockedBy === undefined &&
    conflictsWith === undefined &&
    batch === undefined &&
    !taskFocusFlag.provided &&
    !wakeUpFlag.provided &&
    !handoffFlag.provided &&
    !tagFlags.provided &&
    requirements.length === 0
  ) {
    reportRefusal(
      missingFlagRefusal("task update", "a change to name", "Name what changes: --title, --body/--body-file/--stdin, --project <id>, --chain <name>, --clear-chain, --tags <t1,t2>, --clear-tags, --add-tag <t1,t2>, --remove-tag <t1,t2>, --blocked-by <id1,id2>, --clear-blocked-by, --conflicts-with <id1,id2>, --clear-conflicts-with, --requirements <id1,id2>, --status backlog|open|ongoing|blocked, --task-focus <json>, --wake-after/--wake-cue/--clear-wake-up, --handoff-to/--handoff-summary/--handoff-host/--handoff-after/--clear-handoff, or --batch-model <model> --room-estimate <share>."), TASK_REFUSED)
    return 2
  }
  const res = await applyTaskUpdateArguments(
    deps.engine,
    id,
    {
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(chain !== undefined ? { chain } : {}),
      ...(clearChain ? { chain: null } : {}),
      ...(tagFlags.provided && tagFlags.tags !== undefined ? { tags: tagFlags.tags } : {}),
      ...(tagFlags.provided && tagFlags.addTags !== undefined ? { addTags: tagFlags.addTags } : {}),
      ...(tagFlags.provided && tagFlags.removeTags !== undefined ? { removeTags: tagFlags.removeTags } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(blockedBy !== undefined ? { blockedBy } : {}),
      ...(conflictsWith !== undefined ? { conflictsWith } : {}),
      ...(expectBlockedBy !== undefined ? { expectBlockedBy } : {}),
      ...(batch !== undefined ? { batch } : {}),
      ...(taskFocusFlag.provided && taskFocusFlag.ok ? { taskFocus: taskFocusFlag.steps } : {}),
      ...(wakeUpFlag.provided && wakeUpFlag.ok ? { wakeUp: { ok: true, value: wakeUpFlag.value } } : {}),
      ...(handoffFlag.provided && handoffFlag.ok ? { handoff: { ok: true, value: handoffFlag.value } } : {}),
      ...(requirements.length > 0 ? { requirements } : {}),
    },
    deps.session,
    requirementOptionsOf(),
  )
  if (!res.ok || !res.value) {
    reportRefusal(failedRefusal(`updating the task ${id}`, res.detail ?? "The store did not accept the change."), TASK_REFUSED)
    return 1
  }
  if (res.warning) {
    const subject = res.warning.includes("focus-step") ? "the task focus" : "the conflicting tasks"
    reportWarning(warningMessage(subject, res.warning), TASK_WARNED)
  }
  const claimHint = await claimHintOf(deps.store, res.value, new Date(), "cli")
  printJsonWithMarks(taskPlan(res.value), { ...(claimHint ? { claimHint } : {}), ...summarizeTask(res.value) })
  return 0
}
