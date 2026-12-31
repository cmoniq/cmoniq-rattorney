import { resolveTaskId, resolveTaskIds } from "../core/task-short-id.js"
import type { Store } from "../store/types.js"
import { readConflictsWith } from "./conflicts-with-argument.js"
import { coerceJsonArray } from "./json-array.js"

/**
 * The task ids of the arguments of a work tool, resolved.
 *
 * Every work tool names a task, and a short id names the same task: the resolution
 * happens once for all of them, before a handler sees the arguments.
 */

/** The arguments of a work tool, with the task ids they name. */
export interface WorkToolArgs {
  /** The arguments, with every task id replaced by the full id it names. */
  args: Record<string, unknown>
  /** The task the arguments name - the empty string when they name none. */
  id: string
}

/** Resolve the task ids of the arguments of a work tool. */
export async function resolveWorkToolArgs(
  store: Store,
  input: unknown,
): Promise<WorkToolArgs> {
  const args = (input ?? {}) as Record<string, unknown>
  const resolved: Record<string, unknown> = { ...args }
  if (typeof args.id === "string") resolved.id = await resolveTaskId(store, args.id)
  const blockers = coerceJsonArray<unknown>(args.blockedBy)?.filter(
    (value): value is string => typeof value === "string",
  )
  if (blockers) resolved.blockedBy = await resolveTaskIds(store, blockers)
  const conflicts = readConflictsWith(args.conflictsWith)
  if (conflicts) resolved.conflictsWith = await resolveTaskIds(store, conflicts)
  return { args: resolved, id: typeof resolved.id === "string" ? resolved.id : "" }
}
