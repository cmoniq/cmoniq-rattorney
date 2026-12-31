import type { IncomingMessage, ServerResponse } from "node:http"
import { RequestContractEngine } from "../core/engine.js"
import { ShortTaskIdError } from "../core/task-short-id.js"
import { WorkEngine, type WorkOutcome } from "../core/work-engine.js"
import { isTerminalStatus, type Task, type VerificationStatus } from "../core/work-model.js"
import {
  UI_CONFLICT_RESOLVED,
  UI_REQUEST_CLOSED,
  UI_VERIFICATION_UPDATED,
} from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { unwrapCachedRemoteStore } from "../store/split-store.js"
import type { Store } from "../store/types.js"
import { logActionRefusal, parseInnerSegment, readStrictJsonObject, requirePostAndCsrf } from "./action-body.js"
import type { BackendTopologyStatus } from "./backend-status.js"
import type { SiblingCockpits } from "./cockpit-links.js"
import { UI_HANDOFF_SESSION_ID } from "./handoff-routes.js"
import { sendJson, sendStoreUnavailable } from "./http-helpers.js"
import type { LauncherInfo } from "./ide-launcher.js"
import type { UiTaskCache } from "./task-cache.js"
import { buildTaskDetail } from "./task-overview-model.js"

const ALLOWED_VERIFICATION_STATUSES: ReadonlySet<string> = new Set(["pending", "passed", "failed", "skipped"])
const ALLOWED_CLOSE_KINDS: ReadonlySet<string> = new Set(["accepted", "superseded"])
const ALLOWED_CONFLICT_KEEP: ReadonlySet<string> = new Set(["remote", "local", "board", "client"])

export interface ActionRouteDeps {
  readonly store: Store
  readonly taskCache: UiTaskCache
  readonly getBoundPort: () => number
  readonly csrfToken: string
  readonly now: () => number
  readonly localHost: string
  readonly readCockpits: () => SiblingCockpits
  readonly readLauncherInfo: () => LauncherInfo
  readonly readBackendStatus: (force?: boolean) => Promise<BackendTopologyStatus>
  readonly env?: NodeJS.ProcessEnv
}

function httpStatusForTaskOutcome(outcome: WorkOutcome<Task>): { readonly status: number; readonly error: string } {
  switch (outcome.reason) {
    case "not-found":
      return { status: 404, error: "task_not_found" }
    case "fenced":
    case "leased":
    case "conflict":
      return { status: 409, error: "task_fenced" }
    default:
      return { status: 400, error: "invalid_verification" }
  }
}

async function handleRequestClose(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  rawId: string,
  deps: ActionRouteDeps,
): Promise<void> {
  if (!requirePostAndCsrf(req, res, pathname, deps.getBoundPort, deps.csrfToken)) return
  let requestId: string
  try {
    requestId = decodeURIComponent(rawId).trim()
  } catch {
    logActionRefusal("POST", pathname, 400, "invalid_request_id", "Request identifier is not valid URI encoding.")
    sendJson(res, 400, { error: "invalid_request_id", detail: "Request identifier is not valid URI encoding." }, false)
    return
  }
  const body = await readStrictJsonObject(req, new Set(["kind", "reason"]))
  if (!body.ok) {
    logActionRefusal("POST", pathname, body.status, body.error, body.detail, { cmon_request: requestId })
    sendJson(res, body.status, { error: body.error, detail: body.detail }, false)
    return
  }
  const kind = typeof body.record.kind === "string" ? body.record.kind.trim() : ""
  if (!ALLOWED_CLOSE_KINDS.has(kind)) {
    const detail = `Field \`kind\` must be "accepted" or "superseded".`
    logActionRefusal("POST", pathname, 400, "invalid_kind", detail, { cmon_request: requestId })
    sendJson(res, 400, { error: "invalid_kind", detail }, false)
    return
  }
  let reason: string | undefined
  if (body.record.reason !== undefined) {
    if (typeof body.record.reason !== "string" || body.record.reason.trim().length > 400) {
      const detail = "Field `reason` must be a string of at most 400 characters."
      logActionRefusal("POST", pathname, 400, "invalid_reason", detail, { cmon_request: requestId })
      sendJson(res, 400, { error: "invalid_reason", detail }, false)
      return
    }
    reason = body.record.reason.trim() || undefined
  }
  try {
    const engine = new RequestContractEngine(deps.store)
    const outcome = await engine.closeRequests({
      requestIds: [requestId],
      kind: kind as "accepted" | "superseded",
      ...(reason ? { reason } : { reason: kind === "accepted" ? "accepted in rattorney ui" : "dismissed in rattorney ui" }),
    })
    if (outcome.closed.length === 0) {
      const detail = `No open request found for "${requestId}".`
      logActionRefusal("POST", pathname, 404, "request_not_found", detail, { cmon_request: requestId })
      sendJson(res, 404, { error: "request_not_found", detail }, false)
      return
    }
    getLogger().info(`UI concluded live request ${outcome.closed[0]} (${kind})`, {
      event: UI_REQUEST_CLOSED,
      cmon_request: outcome.closed[0],
      decision_kind: kind,
    })
    sendJson(res, 200, { ok: true, requestId: outcome.closed[0], kind, ...(reason ? { reason } : {}) }, false)
  } catch (err) {
    sendStoreUnavailable(res, err, false)
  }
}

async function handleTaskVerification(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  rawKey: string,
  deps: ActionRouteDeps,
): Promise<void> {
  if (!requirePostAndCsrf(req, res, pathname, deps.getBoundPort, deps.csrfToken)) return
  let taskKey: string
  try {
    taskKey = decodeURIComponent(rawKey).trim()
  } catch {
    logActionRefusal("POST", pathname, 400, "invalid_task_id", "Task identifier is not valid URI encoding.")
    sendJson(res, 400, { error: "invalid_task_id", detail: "Task identifier is not valid URI encoding." }, false)
    return
  }
  const body = await readStrictJsonObject(req, new Set(["index", "check", "status", "comment"]))
  if (!body.ok) {
    logActionRefusal("POST", pathname, body.status, body.error, body.detail)
    sendJson(res, body.status, { error: body.error, detail: body.detail }, false)
    return
  }
  const rawStatus = typeof body.record.status === "string" ? body.record.status.trim() : ""
  if (!ALLOWED_VERIFICATION_STATUSES.has(rawStatus)) {
    const detail = "Field `status` must be one of: pending, passed, failed, skipped."
    logActionRefusal("POST", pathname, 400, "invalid_status", detail)
    sendJson(res, 400, { error: "invalid_status", detail }, false)
    return
  }
  const index = body.record.index
  const check = typeof body.record.check === "string" ? body.record.check.trim() : undefined
  if (index !== undefined && (!Number.isInteger(index) || (index as number) < 1)) {
    const detail = "Field `index` must be a positive 1-based integer."
    logActionRefusal("POST", pathname, 400, "invalid_index", detail)
    sendJson(res, 400, { error: "invalid_index", detail }, false)
    return
  }
  if (index === undefined && !check) {
    const detail = "Provide either 1-based `index` or exact `check` text."
    logActionRefusal("POST", pathname, 400, "missing_selector", detail)
    sendJson(res, 400, { error: "missing_selector", detail }, false)
    return
  }
  let comment: string | undefined
  if (body.record.comment !== undefined) {
    if (typeof body.record.comment !== "string" || body.record.comment.trim().length > 1000) {
      const detail = "Field `comment` must be a string of at most 1000 characters."
      logActionRefusal("POST", pathname, 400, "invalid_comment", detail)
      sendJson(res, 400, { error: "invalid_comment", detail }, false)
      return
    }
    comment = body.record.comment.trim()
  }

  try {
    const ctx = await deps.taskCache.getTaskWithContext(taskKey)
    if (!ctx) {
      const detail = `No task found for "${taskKey}".`
      logActionRefusal("POST", pathname, 404, "task_not_found", detail)
      sendJson(res, 404, { error: "task_not_found", detail }, false)
      return
    }
    if (isTerminalStatus(ctx.task.status)) {
      const detail = `Task ${ctx.task.id} is ${ctx.task.status} (terminal) and its checklist cannot be updated.`
      logActionRefusal("POST", pathname, 400, "invalid_target", detail, { cmon_task: ctx.task.id })
      sendJson(res, 400, { error: "invalid_target", detail }, false)
      return
    }
    const engine = new WorkEngine(deps.store, undefined, { ...(deps.env ? { env: deps.env } : {}) })
    // Never pass `force: true` from browser UI (`SRQ-RAT-214`): active leases stay fenced (409).
    const outcome = await engine.updateVerification({
      taskId: ctx.task.id,
      ...(typeof index === "number" ? { index } : {}),
      ...(check ? { check } : {}),
      status: rawStatus as VerificationStatus,
      ...(comment !== undefined ? { comment } : {}),
      sessionId: UI_HANDOFF_SESSION_ID,
      now: new Date(deps.now()),
    })
    if (!outcome.ok || !outcome.value) {
      const mapped = httpStatusForTaskOutcome(outcome)
      const detail = outcome.detail ?? "Could not update verification check."
      logActionRefusal("POST", pathname, mapped.status, mapped.error, detail, { cmon_task: ctx.task.id })
      sendJson(res, mapped.status, { error: mapped.error, detail }, false)
      return
    }
    deps.taskCache.upsertLocalTask(outcome.value)
    const snapshot = await deps.taskCache.getSnapshot()
    getLogger().info(`UI updated verification check on ${ctx.task.id} (${rawStatus})`, {
      event: UI_VERIFICATION_UPDATED,
      cmon_task: ctx.task.id,
      verification_status: rawStatus,
    })
    sendJson(
      res,
      200,
      {
        ok: true,
        ...buildTaskDetail(outcome.value, snapshot.tasks, deps.now()),
        localHost: deps.localHost,
        cockpits: deps.readCockpits(),
        launcher: deps.readLauncherInfo(),
      },
      false,
      {},
      req.headers["accept-encoding"],
    )
  } catch (err) {
    if (err instanceof ShortTaskIdError) {
      const ambiguous = /names \d+ tasks/.test(err.message)
      const status = ambiguous ? 409 : 404
      const error = ambiguous ? "ambiguous_task_id" : "task_not_found"
      logActionRefusal("POST", pathname, status, error, err.message)
      sendJson(res, status, { error, detail: err.message }, false)
      return
    }
    sendStoreUnavailable(res, err, false)
  }
}

async function handleConflictResolve(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ActionRouteDeps,
): Promise<void> {
  if (!requirePostAndCsrf(req, res, pathname, deps.getBoundPort, deps.csrfToken)) return
  const body = await readStrictJsonObject(req, new Set(["id", "keep"]))
  if (!body.ok) {
    logActionRefusal("POST", pathname, body.status, body.error, body.detail)
    sendJson(res, body.status, { error: body.error, detail: body.detail }, false)
    return
  }
  const id = typeof body.record.id === "string" ? body.record.id.trim() : ""
  const keep = typeof body.record.keep === "string" ? body.record.keep.trim() : ""
  if (!id || !id.includes("/")) {
    const detail = "Field `id` must be a conflict key `<db>/<recordId>`."
    logActionRefusal("POST", pathname, 400, "invalid_conflict_id", detail)
    sendJson(res, 400, { error: "invalid_conflict_id", detail }, false)
    return
  }
  if (!ALLOWED_CONFLICT_KEEP.has(keep)) {
    const detail = `Field \`keep\` must be "remote" or "local".`
    logActionRefusal("POST", pathname, 400, "invalid_keep", detail)
    sendJson(res, 400, { error: "invalid_keep", detail }, false)
    return
  }
  const cached = unwrapCachedRemoteStore(deps.store)
  if (!cached) {
    const detail = "Offline cache is not active on this rattorney UI store."
    logActionRefusal("POST", pathname, 400, "offline_cache_disabled", detail)
    sendJson(res, 400, { error: "offline_cache_disabled", detail }, false)
    return
  }
  try {
    const result = await cached.resolveConflict(id, keep as "remote" | "local" | "board" | "client")
    if (!result.ok) {
      const notFound = /no entry|no parked conflict/i.test(result.message)
      const status = notFound ? 404 : 409
      const error = notFound ? "conflict_not_found" : "conflict_resolve_failed"
      logActionRefusal("POST", pathname, status, error, result.message)
      sendJson(res, status, { error, detail: result.message }, false)
      return
    }
    try {
      await deps.taskCache.getSnapshot({ forceRefresh: true })
    } catch {
      // Best-effort cache refresh; backend status still reports resolved conflict.
    }
    const backend = await deps.readBackendStatus(true)
    getLogger().info(`UI resolved parked conflict ${id} (keep=${keep})`, {
      event: UI_CONFLICT_RESOLVED,
      conflict_id: id,
      conflict_keep: keep,
    })
    sendJson(res, 200, { ok: true, id, keep, message: result.message, backend }, false)
  } catch (err) {
    sendStoreUnavailable(res, err, false)
  }
}

/**
 * Handle narrow CSRF-guarded UI resolution routes (`SRQ-RAT-214`):
 * - `POST /api/requests/:id/close` — accept or dismiss (supersede) an open live request
 * - `POST /api/tasks/:id/verification` — update a verification checklist item on an unfinished task
 * - `POST /api/backend/conflicts/resolve` — resolve a parked offline sync conflict (`remote` or `local`)
 */
export async function handleActionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ActionRouteDeps,
): Promise<boolean> {
  const closeReqId = parseInnerSegment(pathname, "/api/requests/", "/close")
  if (closeReqId !== undefined) {
    await handleRequestClose(req, res, pathname, closeReqId, deps)
    return true
  }
  const verifyTaskKey = parseInnerSegment(pathname, "/api/tasks/", "/verification")
  if (verifyTaskKey !== undefined) {
    await handleTaskVerification(req, res, pathname, verifyTaskKey, deps)
    return true
  }
  if (pathname === "/api/backend/conflicts/resolve") {
    await handleConflictResolve(req, res, pathname, deps)
    return true
  }
  return false
}
