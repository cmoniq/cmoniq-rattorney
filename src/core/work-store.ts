import { ConflictError, StoreUnavailableError, type Store } from "../store/types.js"
import { reportWrittenRecord } from "../logging/outcome-line.js"
import { versionsAfter } from "./task-history.js"
import type { Incident, Task } from "./work-model.js"
import type { WorkOutcome } from "./work-outcome.js"

/**
 * The two writes of the work engine.
 *
 * A document lands only while the revision it was read with is still the one in the
 * store: a writer that moved on wins the race, and the write says so instead of
 * overwriting the work of the other.
 */

/** What a write of a task carries besides the document itself. */
export interface TaskWriteOptions {
  /** The detail a conflict reports - what the caller tells the reader. */
  conflictDetail?: string
  /** The state the task had before this write - the history keeps it. */
  before?: Task
  /** The session that made the change. */
  sessionId?: string
}

/**
 * Write a task under the revision it was read with.
 *
 * The write keeps the history: when the caller names the state the task had before the
 * write, a change of the title, the status, the body, the chain, the predecessors or the
 * checks leaves that state behind, with the time and the session of the change.
 */
export async function writeTask(
  store: Store,
  task: Task,
  rev: string | undefined,
  options: TaskWriteOptions = {},
): Promise<WorkOutcome<Task>> {
  const next = options.before
    ? { ...task, versions: versionsAfter(options.before, task, options.sessionId) }
    : task
  try {
    await store.putTaskIfMatch(next, rev)
    reportWrittenRecord(next.id)
  } catch (err) {
    if (err instanceof ConflictError) {
      return {
        ok: false,
        reason: "conflict",
        conflict: true,
        detail: options.conflictDetail ?? `Another writer changed task ${task.id} first.`,
      }
    }
    throw err
  }
  return { ok: true, value: next }
}

/** Write an incident under the revision it was read with. */
export async function writeIncident(
  store: Store,
  incident: Incident,
  rev: string | undefined,
  conflictDetail?: string,
): Promise<WorkOutcome<Incident>> {
  try {
    await store.putIncidentIfMatch(incident, rev)
    reportWrittenRecord(incident.id)
  } catch (err) {
    if (err instanceof ConflictError) {
      return {
        ok: false,
        reason: "conflict",
        conflict: true,
        detail: conflictDetail ?? `Another writer changed incident ${incident.id} first.`,
      }
    }
    throw err
  }
  return { ok: true, value: incident }
}

/**
 * Whether the store knows a task of this id.
 *
 * During an outage the offline cache answers only for the tasks it holds and refuses the
 * others as unavailable: such an id is not known to exist, so the write decides. Its queued
 * replay rests on "new", and the remote server refuses it when the task is there after all.
 */
export async function taskIsKnown(store: Store, id: string): Promise<boolean> {
  try {
    return (await store.getTask(id)) !== undefined
  } catch (err) {
    if (err instanceof StoreUnavailableError) return false
    throw err
  }
}

/** The refusal of a create whose id exists: create never overwrites a task. */
export function existingTaskDetail(id: string): string {
  return (
    `Task ${id} already exists, and create never overwrites a task. Read it with \`rattorney task show ${id}\` ` +
    "and change it with `rattorney task update`, or create the new task under another title."
  )
}
