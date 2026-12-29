import type { IncomingMessage } from "node:http"
import { projectSuperviseTask } from "../core/supervise-view.js"
import { readBatchMarking, type BatchMarking } from "../core/work-batch.js"
import type { WorkEngine } from "../core/work-engine.js"
import {
  TASK_RESOLUTIONS,
  type Task,
  type TaskFocusStepInput,
  type TaskNoteKind,
  type TaskPatch,
  type TaskResolution,
  type TaskStatus,
  type VerificationStatus,
} from "../core/work-model.js"
import type { WorkOutcome } from "../core/work-outcome.js"
import type { Store } from "../store/types.js"
import type { HttpAccess } from "./http-auth.js"
import {
  decodePathSegment,
  parseJsonObjectBody,
  resolveRouteTaskId,
  statusForWorkRefusal,
  type JsonRespond,
} from "./http-route-helpers.js"

/**
 * Supervision write routes under `/supervise/*` (`SRQ-RAT-201`, `SRQ-RAT-204`, `SRQ-RAT-207`).
 *
 * Accessible only to `supervise` and `full` tokens (never `supervise-read`, `decide`, `work`,
 * or `read`). Every batch mark written through `supervise` requires isolation (`SRQ-TKB-027`).
 * Clearing a veto (`DELETE /supervise/tasks/:id/veto`) requires `full` access; recording
 * incidents under `/supervise/incidents` is refused with `403`.
 */

const ALLOWED_PATCH_KEYS = new Set([
  "title",
  "body",
  "status",
  "project",
  "chain",
  "tags",
  "addTags",
  "removeTags",
  "blockedBy",
  "batch",
  "taskFocus",
  "wakeUp",
  "sessionId",
  "attempt",
  "force",
])

const FORBIDDEN_CREATE_KEYS = new Set(["veto", "delivery", "claim", "commits", "requestIds"])

function invalidRequest(respond: JsonRespond, message: string): true {
  respond(400, { error: { kind: "invalid_request", message } })
  return true
}

function respondTaskOutcome(
  res: WorkOutcome<Task>,
  respond: JsonRespond,
  fallback: string,
  successStatus = 200,
): true {
  if (!res.ok || !res.value) {
    respond(statusForWorkRefusal(res.reason), { error: { kind: res.reason ?? "invalid_request", message: res.detail ?? fallback } })
    return true
  }
  respond(successStatus, { task: projectSuperviseTask(res.value) })
  return true
}

function parseIsolatedBatchMarking(
  raw: unknown,
  requireIsolation: boolean,
): { readonly ok: true; readonly marking: BatchMarking } | { readonly ok: false; readonly message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "batch must be an object with model and roomEstimate." }
  }
  const obj = raw as Record<string, unknown>
  if (requireIsolation && obj.requiresIsolation === false) {
    return {
      ok: false,
      message: "Every batch mark made with the supervise token requires isolation (requiresIsolation cannot be false).",
    }
  }
  const read = readBatchMarking(obj.model, obj.roomEstimate, {
    requiresIsolation: requireIsolation ? true : obj.requiresIsolation,
  })
  if (!read.ok) return { ok: false, message: read.detail }
  return {
    ok: true,
    marking: requireIsolation ? { ...read.marking, requiresIsolation: true } : read.marking,
  }
}

function parseLeaseMs(raw: unknown): { readonly ok: true; readonly leaseMs?: number } | { readonly ok: false; readonly message: string } {
  if (raw === undefined) return { ok: true }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return { ok: false, message: "leaseMinutes must be a positive number." }
  }
  return { ok: true, leaseMs: raw * 60 * 1000 }
}

function parseVerificationList(
  raw: unknown,
): { readonly ok: true; readonly items: Array<{ check: string; status?: VerificationStatus }> } | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: "verification must be an array." }
  }
  const items: Array<{ check: string; status?: VerificationStatus }> = []
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      items.push({ check: item.trim() })
    } else if (item && typeof item === "object" && typeof (item as Record<string, unknown>).check === "string") {
      const entry = item as Record<string, unknown>
      items.push({
        check: (entry.check as string).trim(),
        ...(typeof entry.status === "string" ? { status: entry.status as VerificationStatus } : {}),
      })
    } else {
      return { ok: false, message: "Each verification check must be a non-empty string or check object." }
    }
  }
  return { ok: true, items }
}

/** Handle mutating `/supervise/*` routes for `supervise` and `full` callers. */
export async function handleSuperviseWriteRoute(
  req: IncomingMessage,
  route: string,
  access: HttpAccess,
  store: Store,
  work: WorkEngine,
  now: () => Date,
  respond: JsonRespond,
): Promise<boolean> {
  if (access !== "supervise" && access !== "full") {
    respond(403, { error: "forbidden" })
    return true
  }

  // Recording or mutating incidents is explicitly outside `supervise` scope (`SRQ-RAT-201`).
  if (route === "/supervise/incidents" || route.startsWith("/supervise/incidents/")) {
    respond(403, { error: "forbidden" })
    return true
  }

  // POST /supervise/tasks — create task (including open revert tasks)
  if (route === "/supervise/tasks" && req.method === "POST") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    for (const key of Object.keys(body)) {
      if (FORBIDDEN_CREATE_KEYS.has(key)) {
        respond(403, { error: "forbidden" })
        return true
      }
    }
    const title = typeof body.title === "string" ? body.title.trim() : ""
    const project = typeof body.project === "string" ? body.project.trim() : ""
    if (!title || !project) {
      return invalidRequest(respond, "Creating a task requires non-empty title and project.")
    }
    let batch: BatchMarking | undefined
    if (body.batch !== undefined) {
      const checked = parseIsolatedBatchMarking(body.batch, access === "supervise")
      if (!checked.ok) return invalidRequest(respond, checked.message)
      batch = checked.marking
    }
    let verification: Array<{ check: string; status?: VerificationStatus }> | undefined
    if (body.verification !== undefined) {
      const parsed = parseVerificationList(body.verification)
      if (!parsed.ok) return invalidRequest(respond, parsed.message)
      verification = parsed.items
    }
    const res = await work.createTask({
      title,
      project,
      ...(typeof body.body === "string" ? { body: body.body } : {}),
      ...(typeof body.status === "string" ? { status: body.status as TaskStatus } : {}),
      ...(typeof body.chain === "string" ? { chain: body.chain } : {}),
      ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
      ...(Array.isArray(body.blockedBy) ? { blockedBy: body.blockedBy.filter((b): b is string => typeof b === "string") } : {}),
      ...(verification ? { verification } : {}),
      ...(batch ? { batch } : {}),
      ...(Array.isArray(body.taskFocus) ? { taskFocus: body.taskFocus as readonly TaskFocusStepInput[] } : {}),
      ...(body.wakeUp !== undefined ? { wakeUp: body.wakeUp as never } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Task could not be created.", 201)
  }

  if (!route.startsWith("/supervise/tasks/")) {
    respond(access === "supervise" ? 403 : 404, { error: access === "supervise" ? "forbidden" : "not found" })
    return true
  }

  const parts = route.slice("/supervise/tasks/".length).split("/")
  if (parts.length === 0 || parts.length > 2) {
    respond(access === "supervise" ? 403 : 404, { error: access === "supervise" ? "forbidden" : "not found" })
    return true
  }
  const rawTaskId = decodePathSegment(parts[0] ?? "")
  if (!rawTaskId) return invalidRequest(respond, "Malformed task id encoding.")
  const action = parts[1]

  // DELETE /supervise/tasks/:id/veto — full access ONLY; supervise is refused with 403.
  if (action === "veto" && req.method === "DELETE") {
    if (access !== "full") {
      respond(403, { error: "forbidden" })
      return true
    }
    const resolved = await resolveRouteTaskId(store, rawTaskId)
    if (!resolved.ok) {
      respond(resolved.status, { error: resolved.message })
      return true
    }
    return respondTaskOutcome(await work.clearVeto({ taskId: resolved.id, now: now() }), respond, "Veto could not be cleared.")
  }

  // PATCH /supervise/tasks/:id — update task fields (isolated batch mark, never clears veto)
  if (action === undefined && req.method === "PATCH") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    for (const key of Object.keys(body)) {
      if (!ALLOWED_PATCH_KEYS.has(key)) {
        respond(403, { error: "forbidden" })
        return true
      }
    }
    const resolved = await resolveRouteTaskId(store, rawTaskId)
    if (!resolved.ok) {
      respond(resolved.status, { error: resolved.message })
      return true
    }
    const patch: TaskPatch = {}
    if (typeof body.title === "string") patch.title = body.title
    if (typeof body.body === "string") patch.body = body.body
    if (typeof body.status === "string") patch.status = body.status as TaskStatus
    if (typeof body.project === "string") patch.project = body.project
    if (body.chain === null || typeof body.chain === "string") patch.chain = body.chain
    if (body.tags !== undefined) patch.tags = Array.isArray(body.tags) ? body.tags : [body.tags]
    if (body.addTags !== undefined) patch.addTags = Array.isArray(body.addTags) ? body.addTags : [body.addTags]
    if (body.removeTags !== undefined) patch.removeTags = Array.isArray(body.removeTags) ? body.removeTags : [body.removeTags]
    if (Array.isArray(body.blockedBy)) patch.blockedBy = body.blockedBy.filter((b): b is string => typeof b === "string")
    if (body.taskFocus !== undefined) {
      if (!Array.isArray(body.taskFocus)) return invalidRequest(respond, "taskFocus must be an array.")
      patch.taskFocus = body.taskFocus as readonly TaskFocusStepInput[]
    }
    if (body.wakeUp !== undefined) patch.wakeUp = body.wakeUp as TaskPatch["wakeUp"]
    if (body.batch !== undefined) {
      const checked = parseIsolatedBatchMarking(body.batch, access === "supervise")
      if (!checked.ok) return invalidRequest(respond, checked.message)
      patch.batch = checked.marking
    }
    if (Object.keys(patch).length === 0) {
      return invalidRequest(respond, "Name at least one task field to update.")
    }
    const res = await work.updateTask(resolved.id, patch, {
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
      ...(typeof body.attempt === "number" ? { attempt: body.attempt } : {}),
      ...(body.force === true ? { force: true } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Task could not be updated.")
  }

  if (req.method !== "POST" || action === undefined) {
    respond(access === "supervise" ? 403 : 405, { error: access === "supervise" ? "forbidden" : "method not allowed" })
    return true
  }

  const resolved = await resolveRouteTaskId(store, rawTaskId)
  if (!resolved.ok) {
    respond(resolved.status, { error: resolved.message })
    return true
  }
  const taskId = resolved.id

  if (action === "claim") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : ""
    if (!sessionId) return invalidRequest(respond, "Claiming a task requires a non-empty sessionId.")
    const lease = parseLeaseMs(body.leaseMinutes)
    if (!lease.ok) return invalidRequest(respond, lease.message)
    const res = await work.claimTask({
      taskId,
      sessionId,
      ...(typeof body.worktree === "string" ? { worktree: body.worktree } : {}),
      ...(typeof body.branch === "string" ? { branch: body.branch } : {}),
      ...(lease.leaseMs !== undefined ? { leaseMs: lease.leaseMs } : {}),
      ...(body.ignoreDependencies === true ? { ignoreDependencies: true } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Task could not be claimed.")
  }

  if (action === "renew") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : ""
    if (!sessionId) return invalidRequest(respond, "Renewing a claim requires a non-empty sessionId.")
    const lease = parseLeaseMs(body.leaseMinutes)
    if (!lease.ok) return invalidRequest(respond, lease.message)
    const res = await work.renewLease({
      taskId,
      sessionId,
      ...(lease.leaseMs !== undefined ? { leaseMs: lease.leaseMs } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Lease could not be renewed.")
  }

  if (action === "release") {
    const body = await parseJsonObjectBody(req, respond, { allowEmpty: true })
    if (!body) return true
    const res = await work.releaseTask({
      taskId,
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
      ...(typeof body.attempt === "number" ? { attempt: body.attempt } : {}),
      ...(body.force === true ? { force: true } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Claim could not be released.")
  }

  if (action === "batch") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    const checked = parseIsolatedBatchMarking(body, access === "supervise")
    if (!checked.ok) return invalidRequest(respond, checked.message)
    const patch: TaskPatch = {
      batch: checked.marking,
      ...(Array.isArray(body.taskFocus) ? { taskFocus: body.taskFocus as readonly TaskFocusStepInput[] } : {}),
    }
    const res = await work.updateTask(taskId, patch, {
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
      ...(typeof body.attempt === "number" ? { attempt: body.attempt } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Task could not be marked as batch.")
  }

  if (action === "notes") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    const res = await work.addTaskNote({
      taskId,
      text: body.text as string,
      ...(body.kind !== undefined ? { kind: body.kind as TaskNoteKind } : {}),
      ...(body.approvalId !== undefined ? { approvalId: body.approvalId as string } : {}),
      ...(body.contentHash !== undefined ? { contentHash: body.contentHash as string } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Note could not be appended.")
  }

  if (action === "close") {
    const body = await parseJsonObjectBody(req, respond, { allowEmpty: true })
    if (!body) return true
    const resolution = body.resolution === undefined ? "completed" : body.resolution
    if (typeof resolution !== "string" || !(TASK_RESOLUTIONS as readonly string[]).includes(resolution)) {
      return invalidRequest(respond, `Invalid resolution "${String(resolution)}".`)
    }
    const res = await work.closeTask({
      taskId,
      resolution: resolution as TaskResolution,
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
      ...(typeof body.attempt === "number" ? { attempt: body.attempt } : {}),
      ...(body.force === true ? { force: true } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Task could not be closed.")
  }

  if (action === "veto") {
    const body = await parseJsonObjectBody(req, respond, { allowEmpty: true })
    if (!body) return true
    if (body.clear === true || body.veto === null) {
      respond(403, { error: "forbidden" })
      return true
    }
    const res = await work.recordVeto({
      taskId,
      ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      ...(typeof body.by === "string" ? { by: body.by } : {}),
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
      now: now(),
    })
    return respondTaskOutcome(res, respond, "Veto could not be recorded.")
  }

  respond(access === "supervise" ? 403 : 404, { error: access === "supervise" ? "forbidden" : "not found" })
  return true
}
