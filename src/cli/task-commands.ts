import { withTaskContext } from "../logging/context.js"
import { listFlag, parseArgs } from "./args.js"
import { isJsonValueCommand, splitJsonFlag } from "./json-flag.js"
import { resolveTaskId, resolveTaskIds } from "../core/task-short-id.js"
import { reportRefusal, causeOf } from "../logging/output.js"
import { failedRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"
import { runTaskSubcommand, type TaskCommandDeps } from "./task-subcommands.js"

export type { TaskCommandDeps }

/**
 * The `rattorney task` command group.
 *
 * The group is the human face of the work engine: it creates tasks, shows the ready queue,
 * hands a task over with a lease, records the "done when" checks and closes the task when the
 * checklist is green. Every write carries the session, so the lease of a claimed task fences
 * the writes of another session.
 */

/** Run the `task` command group. */
export async function runTaskCommand(
  sub: string | undefined,
  argv: string[],
  deps: TaskCommandDeps,
): Promise<number> {
  const effectiveArgv = isJsonValueCommand("task", sub) ? argv : splitJsonFlag(argv).argv
  const { flags, multi, positional } = parseArgs(effectiveArgv)

  // A task may be named by its short id; the resolution happens once, here, so that every
  // subcommand accepts it the same way.
  try {
    const taskPosIndex =
      sub === "link" && (positional[0] === "set" || positional[0] === "remove") ? 1 : 0
    if (positional[taskPosIndex]) {
      positional[taskPosIndex] = await resolveTaskId(deps.store, positional[taskPosIndex])
    }
    for (const flag of ["blocked-by", "conflicts-with"]) {
      const named = listFlag(flags, flag)
      if (named.length > 0) flags[flag] = (await resolveTaskIds(deps.store, named)).join(",")
    }
  } catch (err) {
    reportRefusal(failedRefusal("resolving the task id", err instanceof Error ? err.message : String(err)), TASK_REFUSED, causeOf(err))
    return 1
  }

  // The task of the command names the lines that the command writes.
  const contextTaskId =
    sub === "link" && (positional[0] === "set" || positional[0] === "remove") ? positional[1] : positional[0]
  return withTaskContext(contextTaskId, () => runTaskSubcommand(sub, { flags, multi, positional }, deps))
}
