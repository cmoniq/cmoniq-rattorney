import type { IncomingMessage, ServerResponse } from "node:http"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import { projectWorkerStatusView, type WorkerStatus, type WorkerStatusView } from "../core/worker-status.js"
import type { Store } from "../store/types.js"
import { sendJson, sendStoreUnavailable } from "./http-helpers.js"

/** Full JSON payload answered by read-only `GET /api/workers` (`SRQ-RAT-230`). */
export interface WorkersOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly workers: readonly WorkerStatusView[]
}

/** Build the read-only `GET /api/workers` payload with server-computed staleness and task lookup. */
export function buildWorkersOverview(
  workers: readonly WorkerStatus[],
  tasks: readonly Task[],
  nowMs: number = Date.now(),
): WorkersOverviewResponse {
  const byId = new Map<string, { readonly shortId: string; readonly title: string }>()
  for (const task of tasks) {
    const shortId = deriveShortTaskId(task.id)
    const entry = { shortId, title: task.title }
    byId.set(task.id, entry)
    if (!byId.has(shortId)) byId.set(shortId, entry)
  }
  const views = workers
    .map((worker) => projectWorkerStatusView(worker, nowMs, (taskId) => byId.get(taskId)))
    .sort((a, b) => a.id.localeCompare(b.id))
  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    workers: views,
  }
}

/** Serve read-only `GET /api/workers` from the local cockpit UI server (`SRQ-RAT-230`). */
export async function handleWorkersRoute(
  req: IncomingMessage,
  res: ServerResponse,
  headOnly: boolean,
  forceRefresh: boolean,
  store: Store,
  loadTasks: (forceRefresh: boolean) => Promise<readonly Task[]>,
  nowMs: number,
): Promise<void> {
  try {
    const [workerDocs, tasks] = await Promise.all([
      store.listWorkerStatuses(),
      loadTasks(forceRefresh).catch(() => []),
    ])
    sendJson(
      res,
      200,
      buildWorkersOverview(workerDocs.map((doc) => doc.value), tasks, nowMs),
      headOnly,
      {},
      req.headers["accept-encoding"],
    )
  } catch (err) {
    sendStoreUnavailable(res, err, headOnly)
  }
}
