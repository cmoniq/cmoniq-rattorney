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
const MAX_BULK_DISMISS_REQUESTS = 100
const MAX_REQUEST_ID_LENGTH = 200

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

function refuseAction(
  res: ServerResponse,
  pathname: string,
  status: number,
  error: string,
  detail: string,
  extra: Record<string, string> = {},
): void {
  logActionRefusal("POST", pathname, status, error, detail, extra)
  sendJson(res, status, { error, detail }, false)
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
    refuseAction(res, pathname, 400, "invalid_request_id", "Request identifier is not valid URI encoding.")
    return
  }
  const body = await readStrictJsonObject(req, new Set(["kind", "reason"]))
  if (!body.ok) {
    refuseAction(res, pathname, body.status, body.error, body.detail, { cmon_request: requestId })
    return
  }
  const kind = typeof body.record.kind === "string" ? body.record.kind.trim() : ""
  if (!ALLOWED_CLOSE_KINDS.has(kind)) {
    refuseAction(res, pathname, 400, "invalid_kind", `Field \`kind\` must be "accepted" or "superseded".`, { cmon_request: requestId })
    return
  }
  let reason: string | undefined
  if (body.record.reason !== undefined) {
    if (typeof body.record.reason !== "string" || body.record.reason.trim().length > 400) {
      refuseAction(res, pathname, 400, "invalid_reason", "Field `reason` must be a string of at most 400 characters.", { cmon_request: requestId })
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
      refuseAction(res, pathname, 404, "request_not_found", `No open request found for "${requestId}".`, { cmon_request: requestId })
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

async function handleDismissStaleRequests(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ActionRouteDeps,
): Promise<void> {
  if (!requirePostAndCsrf(req, res, pathname, deps.getBoundPort, deps.csrfToken)) return
  const body = await readStrictJsonObject(req, new Set(["requestIds", "reason"]))
  if (!body.ok) {
    refuseAction(res, pathname, body.status, body.error, body.detail)
    return
  }
  const rawIds = body.record.requestIds
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > MAX_BULK_DISMISS_REQUESTS) {
    refuseAction(res, pathname, 400, "invalid_request_ids", `Field \`requestIds\` must be an array of 1 to ${MAX_BULK_DISMISS_REQUESTS} non-empty request IDs.`)
    return
  }
  const uniqueIds: string[] = []
  const seen = new Set<string>()
  for (const item of rawIds) {
    if (typeof item !== "string" || item.includes("\0")) {
      refuseAction(res, pathname, 400, "invalid_request_ids", "Every entry in `requestIds` must be a non-empty string without NUL bytes.")
      return
    }
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > MAX_REQUEST_ID_LENGTH) {
      refuseAction(res, pathname, 400, "invalid_request_ids", `Every entry in \`requestIds\` must be 1 to ${MAX_REQUEST_ID_LENGTH} characters.`)
      return
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      uniqueIds.push(trimmed)
    }
  }
  let reason: string | undefined
  if (body.record.reason !== undefined) {
    if (typeof body.record.reason !== "string" || body.record.reason.includes("\0") || body.record.reason.trim().length > 400) {
      refuseAction(res, pathname, 400, "invalid_reason", "Field `reason` must be a string of at most 400 characters without NUL bytes.")
      return
    }
    reason = body.record.reason.trim() || undefined
  }
  try {
    const engine = new RequestContractEngine(deps.store)
    const effectiveReason = reason ?? "dismissed stale request in rattorney ui"
    const outcome = await engine.closeRequests({ requestIds: uniqueIds, kind: "superseded", reason: effectiveReason })
    if (outcome.closed.length === 0) {
      refuseAction(res, pathname, 404, "request_not_found", "No matching open requests were found to dismiss.")
      return
    }
    const closedSet = new Set(outcome.closed)
    const missing = uniqueIds.filter((id) => !closedSet.has(id))
    getLogger().info(`UI bulk-dismissed ${outcome.closed.length} stale live request(s) (superseded)`, {
      event: UI_REQUEST_CLOSED,
      decision_kind: "superseded",
      closed_count: outcome.closed.length,
      bulk: true,
    })
    sendJson(res, 200, { ok: true, kind: "superseded", closed: outcome.closed, missing, count: outcome.closed.length, reason: effectiveReason }, false)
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
    refuseAction(res, pathname, 400, "invalid_task_id", "Task identifier is not valid URI encoding.")
    return
  }
  const body = await readStrictJsonObject(req, new Set(["index", "check", "status", "comment"]))
  if (!body.ok) {
    refuseAction(res, pathname, body.status, body.error, body.detail)
    return
  }
  const rawStatus = typeof body.record.status === "string" ? body.record.status.trim() : ""
  if (!ALLOWED_VERIFICATION_STATUSES.has(rawStatus)) {
    refuseAction(res, pathname, 400, "invalid_status", "Field `status` must be one of: pending, passed, failed, skipped.")
    return
  }
  const index = body.record.index
  const check = typeof body.record.check === "string" ? body.record.check.trim() : undefined
  if (index !== undefined && (!Number.isInteger(index) || (index as number) < 1)) {
    refuseAction(res, pathname, 400, "invalid_index", "Field `index` must be a positive 1-based integer.")
    return
  }
  if (index === undefined && !check) {
    refuseAction(res, pathname, 400, "missing_selector", "Provide either 1-based `index` or exact `check` text.")
    return
  }
  let comment: string | undefined
  if (body.record.comment !== undefined) {
    if (typeof body.record.comment !== "string" || body.record.comment.trim().length > 1000) {
      refuseAction(res, pathname, 400, "invalid_comment", "Field `comment` must be a string of at most 1000 characters.")
      return
    }
    comment = body.record.comment.trim()
  }

  try {
    const ctx = await deps.taskCache.getTaskWithContext(taskKey)
    if (!ctx) {
      refuseAction(res, pathname, 404, "task_not_found", `No task found for "${taskKey}".`)
      return
    }
    if (isTerminalStatus(ctx.task.status)) {
      refuseAction(res, pathname, 400, "invalid_target", `Task ${ctx.task.id} is ${ctx.task.status} (terminal) and its checklist cannot be updated.`, { cmon_task: ctx.task.id })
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
      refuseAction(res, pathname, mapped.status, mapped.error, outcome.detail ?? "Could not update verification check.", { cmon_task: ctx.task.id })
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
      refuseAction(res, pathname, ambiguous ? 409 : 404, ambiguous ? "ambiguous_task_id" : "task_not_found", err.message)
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
    refuseAction(res, pathname, body.status, body.error, body.detail)
    return
  }
  const id = typeof body.record.id === "string" ? body.record.id.trim() : ""
  const keep = typeof body.record.keep === "string" ? body.record.keep.trim() : ""
  if (!id || !id.includes("/")) {
    refuseAction(res, pathname, 400, "invalid_conflict_id", "Field `id` must be a conflict key `<db>/<recordId>`.")
    return
  }
  if (!ALLOWED_CONFLICT_KEEP.has(keep)) {
    refuseAction(res, pathname, 400, "invalid_keep", `Field \`keep\` must be "remote" or "local".`)
    return
  }
  const cached = unwrapCachedRemoteStore(deps.store)
  if (!cached) {
    refuseAction(res, pathname, 400, "offline_cache_disabled", "Offline cache is not active on this rattorney UI store.")
    return
  }
  try {
    const result = await cached.resolveConflict(id, keep as "remote" | "local" | "board" | "client")
    if (!result.ok) {
      const notFound = /no entry|no parked conflict/i.test(result.message)
      refuseAction(res, pathname, notFound ? 404 : 409, notFound ? "conflict_not_found" : "conflict_resolve_failed", result.message)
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
 * - `POST /api/requests/dismiss-stale` — bulk-dismiss 1–100 stale open requests strictly as `superseded`
 * - `POST /api/tasks/:id/verification` — update a verification checklist item on an unfinished task
 * - `POST /api/backend/conflicts/resolve` — resolve a parked offline sync conflict (`remote` or `local`)
 */
export async function handleActionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ActionRouteDeps,
): Promise<boolean> {
  if (pathname === "/api/requests/dismiss-stale") {
    await handleDismissStaleRequests(req, res, pathname, deps)
    return true
  }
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
