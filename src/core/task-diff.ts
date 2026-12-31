import { cloneTaskHandoff } from "./task-handoff.js"
import { changedStateFields } from "./task-history.js"
import type { TaskHistory, TaskState } from "./work-model.js"

/**
 * The diff of a task: what changed in it after a time.
 *
 * The history of a task is a timeline of the states it had. The diff reads that
 * timeline against a reference time: the state in effect at that time is the base, and
 * the changes after it are what the caller asked for.
 */

/** A change of a task after a reference time: when it happened and what it touched. */
interface TaskDiffChange {
  /** The time of the change. */
  at: string
  /** The session that made the change, when the write named one. */
  session?: string
  /** The names of the fields the change touched. */
  fields: string[]
}

/** What changed in a task after a reference time. */
export interface TaskDiff {
  id: string
  title: string
  /** The reference time the caller asked for. */
  since: string
  /** The time the state of the task now began. */
  currentSince: string
  /** The fields that differ between the state of the reference time and the state now. */
  changedFields: string[]
  /** The values of the changed fields now. */
  current: Partial<TaskState>
  /** The changes after the reference time, oldest first. */
  changes: TaskDiffChange[]
}

/**
 * The time of a value, in milliseconds - `undefined` when the value is not a time.
 *
 * The times of a task are ISO strings; the reference time of a caller may be any
 * spelling a date can be read from.
 */
export function parseSinceTime(value: string): number | undefined {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

/**
 * The fields of a task that a diff against no earlier state names.
 *
 * A reference time before the task existed has no earlier state: every field the task
 * has now was added after it.
 */
function fieldsOfNewTask(state: TaskState): string[] {
  const fields = ["title", "status", "body"]
  if (state.chain) fields.push("chain")
  if (state.tags && state.tags.length > 0) fields.push("tags")
  if (state.blockedBy.length > 0) fields.push("blockedBy")
  if (state.conflictsWith?.length) fields.push("conflictsWith")
  if (state.handoff) fields.push("handoff")
  if (state.verification.length > 0) fields.push("verification")
  return fields
}

/** The values of the named fields of a state - the part of the state a diff carries. */
function valuesOfFields(state: TaskState, fields: string[]): Partial<TaskState> {
  const values: Partial<TaskState> = {}
  for (const field of fields) {
    if (field === "title") values.title = state.title
    else if (field === "status") values.status = state.status
    else if (field === "body") values.body = state.body
    else if (field === "chain") values.chain = state.chain
    else if (field === "tags") values.tags = [...(state.tags ?? [])]
    else if (field === "blockedBy") values.blockedBy = [...state.blockedBy]
    else if (field === "conflictsWith") values.conflictsWith = [...(state.conflictsWith ?? [])]
    else if (field === "handoff") values.handoff = state.handoff ? cloneTaskHandoff(state.handoff) : undefined
    else if (field === "verification") {
      values.verification = state.verification.map((item) => ({ ...item }))
    }
  }
  return values
}

/**
 * What changed in a task after a reference time.
 *
 * The base of the diff is the state that was in effect at the reference time, and the
 * changes are the ones the history records after it. A reference time before the task
 * existed has no base: every field the task has now was added after it.
 */
export function diffTaskSince(history: TaskHistory, since: string): TaskDiff {
  const reference = parseSinceTime(since)
  const versions = history.versions
  const states: TaskState[] = [...versions, history.current]

  // The state in effect at the reference time: the last state that had begun by then.
  let base: TaskState | undefined
  let begins = parseSinceTime(history.createdAt) ?? 0
  for (const version of versions) {
    if (begins <= (reference ?? 0)) base = version
    begins = parseSinceTime(version.at) ?? begins
  }
  if (begins <= (reference ?? 0)) base = history.current

  const changedFields = base
    ? changedStateFields(base, history.current)
    : fieldsOfNewTask(history.current)

  const changes: TaskDiffChange[] = []
  for (const [index, version] of versions.entries()) {
    const at = parseSinceTime(version.at)
    if (at === undefined || at <= (reference ?? 0)) continue
    const change: TaskDiffChange = {
      at: version.at,
      fields: changedStateFields(states[index] ?? version, states[index + 1] ?? history.current),
    }
    if (version.session) change.session = version.session
    changes.push(change)
  }

  return {
    id: history.id,
    title: history.title,
    since,
    currentSince: history.current.at,
    changedFields,
    current: valuesOfFields(history.current, changedFields),
    changes,
  }
}
