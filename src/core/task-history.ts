import type { Store } from "../store/types.js"
import { cloneTaskHandoff, handoffEqual } from "./task-handoff.js"
import type { Task, TaskHistory, TaskState, TaskVersion } from "./work-model.js"

/**
 * The history of a task: the states a change replaced, kept in the task document.
 *
 * The history is append-only. A change of the title, the status, the body, the chain,
 * the predecessors or the checks leaves the earlier state behind, with the time and the
 * session of the change that replaced it. A change of anything else - a note, a commit,
 * the lease of a claim - leaves the history as it was.
 *
 * The versions live inside the task document: the offline outbox keeps one entry per
 * record and the newest content of it, so several changes made while the remote server is down
 * reach the remote server as one document that carries every version of them.
 */

/**
 * The state of a task that the history keeps.
 *
 * The copy is deep enough that the history entry cannot be changed by a later write of
 * the task: the entries of the history are never rewritten.
 */
export function taskState(task: Task): TaskState {
  return {
    title: task.title,
    status: task.status,
    body: task.body,
    ...(task.chain ? { chain: task.chain } : {}),
    ...(task.tags && task.tags.length > 0 ? { tags: [...task.tags] } : {}),
    blockedBy: [...task.blockedBy],
    ...(task.conflictsWith?.length ? { conflictsWith: [...task.conflictsWith] } : {}),
    ...(task.handoff ? { handoff: cloneTaskHandoff(task.handoff) } : {}),
    verification: task.verification.map((item) => ({ ...item })),
  }
}

/**
 * The names of the fields that differ between two states of a task.
 *
 * The list is the one place that says what a change did: the history keeps the earlier
 * version when the list is not empty, and the readable view names the fields that changed.
 */
export function changedStateFields(before: TaskState, after: TaskState): string[] {
  const changed: string[] = []
  if (before.title !== after.title) changed.push("title")
  if (before.status !== after.status) changed.push("status")
  if (before.body !== after.body) changed.push("body")
  if ((before.chain ?? "") !== (after.chain ?? "")) changed.push("chain")
  const beforeTags = before.tags ?? []
  const afterTags = after.tags ?? []
  if (
    beforeTags.length !== afterTags.length ||
    beforeTags.some((tag, index) => tag !== afterTags[index])
  ) {
    changed.push("tags")
  }
  if (
    before.blockedBy.length !== after.blockedBy.length ||
    before.blockedBy.some((id, index) => id !== after.blockedBy[index])
  ) {
    changed.push("blockedBy")
  }
  if ((before.conflictsWith ?? []).join() !== (after.conflictsWith ?? []).join()) changed.push("conflictsWith")
  if (!handoffEqual(before.handoff, after.handoff)) {
    changed.push("handoff")
  }
  if (before.verification.length !== after.verification.length) {
    changed.push("verification")
  } else if (
    before.verification.some((item, index) => {
      const other = after.verification[index]
      return (
        item.check !== other.check ||
        item.status !== other.status ||
        item.revision !== other.revision ||
        (item.comment ?? "") !== (other.comment ?? "") ||
        (item.updatedAt ?? "") !== (other.updatedAt ?? "")
      )
    })
  ) {
    changed.push("verification")
  }
  return changed
}

/**
 * Whether two states of a task differ in a field the history keeps.
 *
 * The comparison is what decides whether a change leaves a version behind.
 */
export function taskStateChanged(before: TaskState, after: TaskState): boolean {
  return changedStateFields(before, after).length > 0
}

/**
 * The versions of a task after a change.
 *
 * The change that replaced the earlier state is the one the new entry names: its time
 * is the time of the change and its session the session that made it.
 */
export function versionsAfter(before: Task, after: Task, sessionId?: string): TaskVersion[] {
  const earlier = before.versions ?? []
  if (!taskStateChanged(taskState(before), taskState(after))) return [...earlier]
  return [
    ...earlier,
    {
      at: after.updatedAt,
      ...(sessionId ? { session: sessionId } : {}),
      ...taskState(before),
    },
  ]
}

/**
 * The history of a task: its earlier versions in the order of the changes, and the
 * state it has now.
 *
 * The entries read as a timeline: a version held the task from the change before it
 * until its own `at`, and the current state holds it from the last change on.
 */
export function buildTaskHistory(task: Task): TaskHistory {
  const versions = (task.versions ?? []).map((version) => ({
    ...version,
    ...(version.tags && version.tags.length > 0 ? { tags: [...version.tags] } : {}),
    blockedBy: [...version.blockedBy],
    ...(version.conflictsWith?.length ? { conflictsWith: [...version.conflictsWith] } : {}),
    ...(version.handoff ? { handoff: cloneTaskHandoff(version.handoff) } : {}),
    verification: version.verification.map((item) => ({ ...item })),
  }))
  const last = versions[versions.length - 1]
  return {
    id: task.id,
    title: task.title,
    createdAt: task.createdAt,
    versions,
    current: {
      // The current state began with the last change - the one the last version names.
      at: last?.at ?? task.createdAt,
      ...(last?.session ? { session: last.session } : {}),
      ...taskState(task),
    },
  }
}

/**
 * The history of a task, read from the store.
 *
 * The store is the door to the documents of the work; the history is one of them.
 */
export async function readTaskHistory(store: Store, id: string): Promise<TaskHistory | undefined> {
  const stored = await store.getTask(id)
  if (!stored) return undefined
  return buildTaskHistory(stored.value)
}
