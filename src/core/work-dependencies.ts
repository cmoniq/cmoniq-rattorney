import type { Store } from "../store/types.js"
import type { Task } from "./work-model.js"

/**
 * The dependencies of a task: the tasks that have to be closed before it is worked.
 *
 * The rules of a dependency live here, so that every way of naming a predecessor - the
 * command line, the MCP tool, the OpenCode tool - is held by the same code. A check that
 * lives in one caller only is a check that the other callers do not have.
 */

/**
 * The detail of the refusal of a predecessor that does not exist, if there is one.
 *
 * A predecessor that does not exist is a task that waits forever: it is never closed, so the
 * task behind it never becomes ready. The names are checked before the write, because a
 * dependency on nothing is a mistake of the caller, not a state of the remote server.
 */
export async function missingPredecessorDetail(
  store: Store,
  ids: string[],
): Promise<string | undefined> {
  const missing: string[] = []
  for (const id of ids) {
    const predecessor = await store.getTask(id)
    if (!predecessor) missing.push(id)
  }
  if (missing.length === 0) return undefined
  if (missing.length === 1) return `The predecessor ${missing[0]} does not exist.`
  return `The predecessors ${missing.join(", ")} do not exist.`
}

/**
 * The predecessors of a task that are not `resolved` yet.
 *
 * A task is ready when every predecessor is resolved; the ones that are not are the blockers
 * that keep it waiting.
 */
export async function blockingPredecessors(store: Store, task: Task): Promise<string[]> {
  const blockers: string[] = []
  for (const id of task.blockedBy) {
    const predecessor = await store.getTask(id)
    if (!predecessor || predecessor.value.status !== "resolved") blockers.push(id)
  }
  return blockers
}

/**
 * The detail of the refusal of a change that expected other predecessors, if there is one.
 *
 * The caller names the predecessors it saw before it decided on the change. When they have
 * moved on since - another session changed them in the meantime - the change is refused:
 * writing over a change that nobody looked at loses what the other session did.
 *
 * The comparison is against the stored task, so it is exact against the state the write is
 * based on. The order of the names does not matter - a set is a set.
 */
export function refusedPredecessorChange(
  task: Task,
  expected: string[] | undefined,
): string | undefined {
  if (expected === undefined) return undefined
  const actual = [...task.blockedBy].sort().join(",")
  const wanted = [...expected].sort().join(",")
  if (actual === wanted) return undefined
  return `The predecessors of ${task.id} are ${actual || "none"} - the change expected ${wanted || "none"}.`
}

/**
 * Whether `blockedBy` would close a cycle in the dependency graph.
 *
 * The edges of the graph point from a task to its predecessors, so a cycle exists when a
 * new predecessor reaches the task itself.
 */
export async function detectCycle(
  store: Store,
  taskId: string,
  blockedBy: string[],
): Promise<string[] | undefined> {
  if (blockedBy.includes(taskId)) return [taskId]
  // Walk predecessor layers via targeted key lookups instead of scanning every task in the store.
  const byId = new Map<string, Task>()
  let frontier = [...new Set(blockedBy)]
  while (frontier.length > 0) {
    const missing = frontier.filter((id) => !byId.has(id))
    if (missing.length === 0) break
    const fetched = await store.listTasks({ ids: missing })
    const nextFrontier: string[] = []
    for (const doc of fetched) {
      byId.set(doc.value.id, doc.value)
      for (const dep of doc.value.blockedBy) {
        if (!byId.has(dep)) nextFrontier.push(dep)
      }
    }
    frontier = [...new Set(nextFrontier)]
  }
  const reaches = (from: string, seen: Set<string>): string[] | undefined => {
    if (from === taskId) return [from]
    if (seen.has(from)) return undefined
    seen.add(from)
    const task = byId.get(from)
    if (!task) return undefined
    for (const dep of task.blockedBy) {
      const path = reaches(dep, seen)
      if (path) return [from, ...path]
    }
    return undefined
  }
  for (const dep of blockedBy) {
    const path = reaches(dep, new Set())
    if (path) return [taskId, ...path]
  }
  return undefined
}
