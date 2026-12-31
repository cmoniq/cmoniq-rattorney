import type { Store } from "../store/types.js"
import { trimAround } from "./input-patterns.js"
import type { MessageRecord, RequestEntry } from "./model.js"
import { normalizeHoldOperation, type ListedRequestHold, type OpenHoldSummary } from "./request-hold-model.js"
import { lookupTaskById } from "./request-hold-mutations.js"
import { viewThreadOf } from "./view_engine.js"
import { isTerminalStatus, type Task } from "./work-model.js"

/** Query stored holds filtered by optional session, task, and open/all state (`SRQ-RAT-226`). */
export async function listRequestHolds(
  store: Store,
  options: { readonly session?: string; readonly taskId?: string; readonly includeAll?: boolean } = {},
): Promise<{ readonly ok: true; readonly holds: ListedRequestHold[] } | { readonly ok: false; readonly message: string }> {
  let task: Task | undefined
  let taskRequestIds: ReadonlySet<string> | undefined
  if (options.taskId !== undefined) {
    task = await lookupTaskById(store, options.taskId)
    if (!task) {
      return { ok: false, message: `Task ${options.taskId} does not exist.` }
    }
    taskRequestIds = new Set(task.requestIds)
  }

  const records =
    options.session !== undefined && trimAround(options.session).length > 0
      ? await store.listMessagesBySession(trimAround(options.session))
      : await store.listAllMessages()

  const holds: ListedRequestHold[] = []
  for (const record of records) {
    for (const req of record.requests) {
      if (!req.holds || req.holds.length === 0) continue
      if (task) {
        const linked = req.reading?.taskId === task.id || taskRequestIds!.has(req.id)
        if (!linked) continue
      }
      const title = req.reading?.title?.trim() || undefined
      const taskId = req.reading?.taskId?.trim() || undefined
      for (const hold of req.holds) {
        if (!options.includeAll && hold.state !== "open") continue
        holds.push({
          requestId: req.id,
          ...(title ? { title } : {}),
          session: record.session,
          ...(taskId ? { taskId } : {}),
          operation: hold.operation,
          state: hold.state,
          createdAt: hold.createdAt,
          ...(hold.answer !== undefined ? { answer: hold.answer } : {}),
          ...(hold.source !== undefined ? { source: hold.source } : {}),
          ...(hold.liftedAt !== undefined ? { liftedAt: hold.liftedAt } : {}),
        })
      }
    }
  }
  return { ok: true, holds }
}

/** Collect every `open` request hold derived from the requests listed in `task.requestIds` (`SRQ-RAT-226`). */
export async function openHoldsForTask(
  store: Store,
  task: Pick<Task, "requestIds">,
): Promise<OpenHoldSummary[]> {
  if (!task.requestIds || task.requestIds.length === 0) return []
  const summaries: OpenHoldSummary[] = []
  const seen = new Set<string>()
  const seenRequestIds = new Set<string>()
  for (const requestId of task.requestIds) {
    if (seenRequestIds.has(requestId)) continue
    seenRequestIds.add(requestId)
    const record = await store.findMessageByRequestId(requestId)
    const req = record?.requests.find((r) => r.id === requestId)
    if (!req?.holds || req.holds.length === 0) continue
    const title = req.reading?.title?.trim() || undefined
    for (const hold of req.holds) {
      if (hold.state !== "open") continue
      const key = `${req.id}\0${normalizeHoldOperation(hold.operation)}\0${hold.createdAt}`
      if (seen.has(key)) continue
      seen.add(key)
      summaries.push({
        requestId: req.id,
        ...(title ? { title } : {}),
        operation: hold.operation,
        createdAt: hold.createdAt,
      })
    }
  }
  return summaries
}

/**
 * Collect every `open` request hold relevant to a governing message (`SRQ-RAT-226`, `SRQ-RAT-209`):
 * (a) requests of the governing message,
 * (b) earlier requests of the session not linked to another terminal task,
 * (c) any request in the continuation chain of a request of the governing message, and
 * (d) any request linked via `requestIds` to a task referenced by a request of the governing message.
 */
export async function collectRelevantOpenHolds(
  store: Store,
  sessionRecords: readonly MessageRecord[],
  current: MessageRecord,
): Promise<OpenHoldSummary[]> {
  const summaries: OpenHoldSummary[] = []
  const seenHoldKeys = new Set<string>()
  const seenRequests = new Set<string>()
  const taskCache = new Map<string, Task | null>()

  const getTaskCached = async (rawTaskId: string): Promise<Task | undefined> => {
    if (taskCache.has(rawTaskId)) return taskCache.get(rawTaskId) ?? undefined
    const task = await lookupTaskById(store, rawTaskId)
    taskCache.set(rawTaskId, task ?? null)
    if (task && task.id !== rawTaskId) taskCache.set(task.id, task)
    return task
  }

  const pushRequestOpenHolds = (req: RequestEntry): void => {
    if (seenRequests.has(req.id)) return
    seenRequests.add(req.id)
    if (!req.holds || req.holds.length === 0) return
    const title = req.reading?.title?.trim() || undefined
    for (const hold of req.holds) {
      if (hold.state !== "open") continue
      const key = `${req.id}\0${normalizeHoldOperation(hold.operation)}\0${hold.createdAt}`
      if (seenHoldKeys.has(key)) continue
      seenHoldKeys.add(key)
      summaries.push({
        requestId: req.id,
        ...(title ? { title } : {}),
        operation: hold.operation,
        createdAt: hold.createdAt,
      })
    }
  }

  const currentTaskIds = new Set<string>()
  const referencedTasks: Task[] = []
  for (const req of current.requests) {
    const rawTaskId = req.reading?.taskId?.trim()
    if (!rawTaskId) continue
    currentTaskIds.add(rawTaskId)
    const task = await getTaskCached(rawTaskId)
    if (task) {
      currentTaskIds.add(task.id)
      if (!referencedTasks.some((t) => t.id === task.id)) referencedTasks.push(task)
    }
  }

  for (const req of current.requests) {
    pushRequestOpenHolds(req)
  }

  for (const rec of sessionRecords) {
    if (rec.id === current.id) continue
    for (const req of rec.requests) {
      if (!req.holds?.some((h) => h.state === "open")) continue
      const earlierTaskId = req.reading?.taskId?.trim()
      if (earlierTaskId && !currentTaskIds.has(earlierTaskId)) {
        const earlierTask = await getTaskCached(earlierTaskId)
        if (earlierTask && !currentTaskIds.has(earlierTask.id) && isTerminalStatus(earlierTask.status)) {
          continue
        }
      }
      pushRequestOpenHolds(req)
    }
  }

  for (const req of current.requests) {
    if (!req.continues) continue
    try {
      const chain = await viewThreadOf(store, req.id)
      for (const step of chain) pushRequestOpenHolds(step.request)
    } catch {
      // Best-effort traversal: an unavailable cross-session lookup does not fail surfacing.
    }
  }

  for (const task of referencedTasks) {
    for (const linkedRequestId of task.requestIds) {
      if (seenRequests.has(linkedRequestId)) continue
      const linkedRecord = await store.findMessageByRequestId(linkedRequestId)
      const linkedReq = linkedRecord?.requests.find((r) => r.id === linkedRequestId)
      if (linkedReq) pushRequestOpenHolds(linkedReq)
    }
  }

  return summaries
}
