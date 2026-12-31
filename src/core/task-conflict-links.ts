import type { Store } from "../store/types.js"
import type { Task } from "./work-model.js"
import type { WorkOutcome } from "./work-outcome.js"
import { writeTask } from "./work-store.js"

/**
 * The writes of the relation between conflicting tasks.
 *
 * Both tasks carry the relation, so each of them lists it without a search through the whole
 * store. A claim on the other task does not matter here: the relation is no work on that task.
 */

/** Tries for one write: a session that renews its lease can change the same task in between. */
const MAX_LINK_ATTEMPTS = 3

interface LinkOptions {
  /** The time of the change, the same on every task it touches. */
  stamp: string
  sessionId?: string
}

/** Why `conflictsWith` cannot be written, or nothing when every entry is another known task. */
export async function refusedConflictEntries(
  store: Store,
  taskId: string,
  conflictsWith: readonly string[],
): Promise<string | undefined> {
  if (conflictsWith.length === 0) return undefined
  if (conflictsWith.includes(taskId)) {
    return `conflictsWith names ${taskId}, which is the task itself - a task conflicts only with another task.`
  }
  const known = new Set((await store.listTasks({ ids: conflictsWith })).map((doc) => doc.value.id))
  const unknown = conflictsWith.filter((id) => !known.has(id))
  if (unknown.length === 0) return undefined
  return `conflictsWith names ${unknown.join(", ")}, but no such task exists.`
}

/**
 * Write the relation of a saved task on the other tasks too.
 *
 * Every task that the saved one names gets the entry, and a task it no longer names loses it. The
 * saved task stands by then, so a write that fails is a warning of the outcome, not a refusal.
 */
export async function linkConflictingTasks(
  store: Store,
  saved: WorkOutcome<Task>,
  before: readonly string[],
  opts: LinkOptions,
): Promise<WorkOutcome<Task>> {
  if (!saved.ok || !saved.value) return saved
  const { id, conflictsWith = [] } = saved.value
  const failed: string[] = []
  for (const other of new Set([...conflictsWith, ...before])) {
    if (!(await setConflictEntry(store, other, id, conflictsWith.includes(other), opts))) failed.push(other)
  }
  if (failed.length === 0) return saved
  const warning = `The change of conflictsWith is saved on ${id}, but not on ${failed.join(", ")} - send the same conflictsWith again.`
  return { ...saved, warning: saved.warning ? `${saved.warning} ${warning}` : warning }
}

/** Add `entry` to the conflicts of one task, or remove it. Answers whether the task is in the wanted state. */
async function setConflictEntry(
  store: Store,
  taskId: string,
  entry: string,
  wanted: boolean,
  opts: LinkOptions,
): Promise<boolean> {
  try {
    for (let attempt = 0; attempt < MAX_LINK_ATTEMPTS; attempt += 1) {
      const stored = await store.getTask(taskId)
      if (!stored) return !wanted
      const names = stored.value.conflictsWith ?? []
      if (names.includes(entry) === wanted) return true
      const next: Task = {
        ...stored.value,
        conflictsWith: wanted ? [...names, entry] : names.filter((name) => name !== entry),
        updatedAt: opts.stamp,
      }
      if (next.conflictsWith?.length === 0) delete next.conflictsWith
      const written = await writeTask(store, next, stored.rev, { before: stored.value, sessionId: opts.sessionId })
      if (written.ok) return true
      if (written.reason !== "conflict") return false
    }
  } catch {
    // The caller names the task in its warning: the first task is already saved.
  }
  return false
}
