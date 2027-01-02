import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"

interface CachedTaskIndex {
  readonly tasks: readonly Task[]
  readonly byId: Map<string, Task>
  readonly byShortId: Map<string, Task>
  readonly ongoing: readonly Task[]
}

export interface ScopedTriageTaskLoader {
  loadTasksById(taskIds: readonly string[]): Promise<ReadonlyMap<string, Task> | undefined>
  loadTaskClosure(targetTasks: readonly Task[]): Promise<ReadonlyMap<string, Task> | undefined>
}

/**
 * Memoized lookup index over a UI task snapshot so request triage resolves and classifies only
 * linked open-request tasks plus their transitive predecessor/ongoing-conflict closure instead of
 * re-hashing and classifying the entire board on every poll.
 */
export function createScopedTriageTaskLoader(
  getTasksSnapshot?: () => Promise<readonly Task[]>,
): () => ScopedTriageTaskLoader {
  let cachedIndex: CachedTaskIndex | undefined

  const readIndex = async (): Promise<CachedTaskIndex | undefined> => {
    if (!getTasksSnapshot) return undefined
    const allTasks = await getTasksSnapshot()
    if (cachedIndex && cachedIndex.tasks === allTasks) return cachedIndex
    const byId = new Map<string, Task>()
    const byShortId = new Map<string, Task>()
    const ongoing: Task[] = []
    for (const task of allTasks) {
      byId.set(task.id, task)
      byShortId.set(deriveShortTaskId(task.id), task)
      if (task.status === "ongoing") ongoing.push(task)
    }
    cachedIndex = { tasks: allTasks, byId, byShortId, ongoing }
    return cachedIndex
  }

  return () => {
    let activeIndex: CachedTaskIndex | undefined
    const getActiveIndex = async () => {
      if (activeIndex === undefined) activeIndex = await readIndex()
      return activeIndex
    }
    return {
      async loadTasksById(taskIds: readonly string[]): Promise<ReadonlyMap<string, Task> | undefined> {
        if (taskIds.length === 0 || !getTasksSnapshot) return new Map()
        try {
          const index = await getActiveIndex()
          if (!index) return new Map()
          const map = new Map<string, Task>()
          for (const rawId of taskIds) {
            const task = index.byId.get(rawId) ?? index.byShortId.get(rawId)
            if (!task) continue
            map.set(rawId, task)
            map.set(task.id, task)
            map.set(deriveShortTaskId(task.id), task)
          }
          return map
        } catch {
          return undefined
        }
      },
      async loadTaskClosure(targetTasks: readonly Task[]): Promise<ReadonlyMap<string, Task> | undefined> {
        if (targetTasks.length === 0) return new Map()
        try {
          const index = await getActiveIndex()
          const closure = new Map<string, Task>(targetTasks.map((t) => [t.id, t]))
          if (!index) return closure
          const queue: Task[] = [...targetTasks]
          while (queue.length > 0) {
            const current = queue.pop()!
            for (const predId of current.blockedBy) {
              if (closure.has(predId)) continue
              const pred = index.byId.get(predId)
              if (pred) {
                closure.set(pred.id, pred)
                queue.push(pred)
              }
            }
          }
          if (targetTasks.some((t) => t.status === "open")) {
            for (const ongoing of index.ongoing) {
              if (!closure.has(ongoing.id)) closure.set(ongoing.id, ongoing)
            }
          }
          return closure
        } catch {
          return new Map(targetTasks.map((t) => [t.id, t]))
        }
      },
    }
  }
}
