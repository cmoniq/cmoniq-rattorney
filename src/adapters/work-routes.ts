import type { IncomingMessage, ServerResponse } from "node:http"
import { projectSuperviseTask } from "../core/supervise-view.js"
import { NON_DECISION_NOTE_KINDS } from "../core/task-notes.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { WorkEngine } from "../core/work-engine.js"
import {
  isClaimActive,
  isTerminalStatus,
  type FocusStepActionInput,
  type TaskNoteKind,
  type VerificationStatus,
} from "../core/work-model.js"
import type { Store } from "../store/types.js"
import type { HttpCaller } from "./http-auth.js"
import { sendJson } from "./http-answer.js"
import {
  decodePathSegment,
  parseJsonObjectBody,
  resolveRouteTaskId,
  statusForWorkRefusal,
} from "./http-route-helpers.js"
import type { WorkTokenRegistry } from "./work-token-registry.js"

/**
 * Single-task `work` token issuance and scoped routes under `/work/*` (`SRQ-RAT-199`,
 * `SRQ-RAT-203`).
 *
 * - `POST /work/tokens`: mints a run-issued `work` token bound to `(taskId, sessionId, attempt)`
 *   for an active claim. Strictly restricted to the full service token (`403` for every narrow
 *   token including `supervise`).
 * - `GET /work/tasks/:id`: read the bound task.
 * - `POST /work/tasks/:id/verification`: update a verification check (accepting an explicit
 *   full commit SHA revision without requiring a local git checkout).
 * - `POST /work/tasks/:id/focus-step`: advance the active focus step in declared order.
 * - `POST /work/tasks/:id/notes`: append a non-decision note (`handoff`, `problem`, `info`).
 */

const VERIFICATION_STATUSES = new Set<VerificationStatus>(["pending", "passed", "failed", "skipped"])
const ALLOWED_VERIFICATION_KEYS = new Set(["index", "check", "status", "comment", "revision"])
const ALLOWED_FOCUS_STEP_KEYS = new Set(["action", "step", "evidence", "reason"])
const ALLOWED_NOTE_KEYS = new Set(["text", "kind"])

/** Handle `/work/*` routes. Returns `true` when the path starts with `/work`. */
export async function handleWorkRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  caller: HttpCaller,
  store: Store,
  work: WorkEngine,
  workTokens: WorkTokenRegistry,
  now: () => Date,
  extraHeaders: Record<string, string>,
): Promise<boolean> {
  if (route !== "/work" && !route.startsWith("/work/")) return false

  const respond = (status: number, body: unknown) => sendJson(res, status, body, extraHeaders, req)
  if (caller.access === "none") {
    respond(401, { error: "unauthorized" })
    return true
  }

  // POST /work/tokens — ONLY the full service token may mint a `work` token (`SRQ-RAT-203`).
  if (route === "/work/tokens") {
    if (caller.access !== "full") {
      respond(403, { error: "forbidden" })
      return true
    }
    if (req.method !== "POST") {
      respond(405, { error: "method not allowed" })
      return true
    }
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    if (typeof body.taskId !== "string" || !body.taskId.trim()) {
      respond(400, { error: { kind: "invalid_request", message: "Issuing a work token requires a non-empty taskId." } })
      return true
    }
    const resolved = await resolveRouteTaskId(store, body.taskId)
    if (!resolved.ok) {
      respond(resolved.status, { error: resolved.message })
      return true
    }
    const stored = await store.getTask(resolved.id)
    if (!stored) {
      respond(404, { error: `Task ${body.taskId} does not exist.` })
      return true
    }
    const task = stored.value
    const nowDate = now()
    const nowMs = nowDate.getTime()
    if (isTerminalStatus(task.status)) {
      respond(409, { error: { kind: "closed", message: `Task ${task.id} is ${task.status} and cannot receive a work token.` } })
      return true
    }
    if (task.veto) {
      respond(409, { error: { kind: "vetoed", message: `Task ${task.id} carries a recorded veto and cannot receive a work token.` } })
      return true
    }
    const claim = task.claim
    if (!claim || !isClaimActive(claim, nowMs)) {
      respond(409, { error: { kind: "expired", message: `Task ${task.id} has no active claim.` } })
      return true
    }
    if (body.sessionId !== undefined) {
      if (typeof body.sessionId !== "string" || !body.sessionId.trim()) {
        respond(400, { error: { kind: "invalid_request", message: "sessionId must be a non-empty string." } })
        return true
      }
      if (body.sessionId.trim() !== claim.sessionId) {
        respond(409, { error: { kind: "fenced", message: `Task ${task.id} is claimed by another session.` } })
        return true
      }
    }
    if (body.attempt !== undefined) {
      if (typeof body.attempt !== "number" || !Number.isInteger(body.attempt) || body.attempt < 1) {
        respond(400, { error: { kind: "invalid_request", message: "attempt must be a positive integer." } })
        return true
      }
      if (body.attempt !== claim.attempt) {
        respond(409, { error: { kind: "fenced", message: `Task ${task.id} active claim attempt is ${claim.attempt}, not ${body.attempt}.` } })
        return true
      }
    }

    const minted = workTokens.mint({
      taskId: task.id,
      sessionId: claim.sessionId,
      attempt: claim.attempt,
      issuedAt: nowDate.toISOString(),
    })
    respond(201, {
      token: minted.token,
      taskId: task.id,
      shortId: deriveShortTaskId(task.id),
      sessionId: claim.sessionId,
      attempt: claim.attempt,
      leaseExpiresAt: claim.leaseExpiresAt,
    })
    return true
  }

  if (caller.access !== "work" && caller.access !== "full") {
    respond(403, { error: "forbidden" })
    return true
  }

  if (!route.startsWith("/work/tasks/")) {
    respond(caller.access === "full" ? 404 : 403, { error: caller.access === "full" ? "not found" : "forbidden" })
    return true
  }

  const parts = route.slice("/work/tasks/".length).split("/")
  if (parts.length === 0 || parts.length > 2) {
    respond(caller.access === "full" ? 404 : 403, { error: caller.access === "full" ? "not found" : "forbidden" })
    return true
  }
  const rawTaskId = decodePathSegment(parts[0] ?? "")
  if (!rawTaskId) {
    respond(caller.access === "work" ? 403 : 400, {
      error: caller.access === "work" ? "forbidden" : { kind: "invalid_request", message: "Malformed task id encoding." },
    })
    return true
  }
  const action = parts[1]

  const resolved = await resolveRouteTaskId(store, rawTaskId)
  if (caller.access === "work") {
    // Strictly refuse any task other than the single bound task without leaking existence.
    if (!resolved.ok || resolved.id !== caller.workBinding?.taskId) {
      respond(403, { error: "forbidden" })
      return true
    }
  } else if (!resolved.ok) {
    respond(resolved.status, { error: resolved.message })
    return true
  }
  const taskId = resolved.id
  const boundSessionId = caller.workBinding?.sessionId
  const boundAttempt = caller.workBinding?.attempt

  // GET /work/tasks/:id — read bound task
  if (action === undefined && req.method === "GET") {
    const stored = await store.getTask(taskId)
    if (!stored) {
      respond(404, { error: `Task ${rawTaskId} does not exist.` })
      return true
    }
    respond(200, { generatedAt: now().toISOString(), task: projectSuperviseTask(stored.value) })
    return true
  }

  // POST /work/tasks/:id/verification — record verification check with explicit full commit SHA
  if (action === "verification" && req.method === "POST") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    for (const key of Object.keys(body)) {
      if (!ALLOWED_VERIFICATION_KEYS.has(key)) {
        respond(caller.access === "work" ? 403 : 400, {
          error: caller.access === "work" ? "forbidden" : { kind: "invalid_request", message: `Unknown field "${key}".` },
        })
        return true
      }
    }
    if (typeof body.status !== "string" || !VERIFICATION_STATUSES.has(body.status as VerificationStatus)) {
      respond(400, { error: { kind: "invalid_request", message: "status must be one of: pending, passed, failed, skipped." } })
      return true
    }
    if (body.revision !== undefined && typeof body.revision !== "string") {
      respond(400, { error: { kind: "invalid_request", message: "revision must be a full commit SHA string." } })
      return true
    }
    const resOutcome = await work.updateVerification({
      taskId,
      ...(typeof body.index === "number" ? { index: body.index } : {}),
      ...(typeof body.check === "string" ? { check: body.check } : {}),
      status: body.status as VerificationStatus,
      ...(typeof body.comment === "string" ? { comment: body.comment } : {}),
      ...(typeof body.revision === "string" ? { revision: body.revision } : {}),
      trustExplicitRevision: true,
      ...(boundSessionId !== undefined ? { sessionId: boundSessionId } : {}),
      ...(boundAttempt !== undefined ? { attempt: boundAttempt } : {}),
      now: now(),
    })
    if (!resOutcome.ok || !resOutcome.value) {
      respond(statusForWorkRefusal(resOutcome.reason), {
        error: { kind: resOutcome.reason ?? "invalid_request", message: resOutcome.detail ?? "Verification check could not be updated." },
      })
      return true
    }
    respond(200, { task: projectSuperviseTask(resOutcome.value) })
    return true
  }

  // POST /work/tasks/:id/focus-step — advance active focus step in declared order
  if (action === "focus-step" && req.method === "POST") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    for (const key of Object.keys(body)) {
      if (!ALLOWED_FOCUS_STEP_KEYS.has(key)) {
        respond(caller.access === "work" ? 403 : 400, {
          error: caller.access === "work" ? "forbidden" : { kind: "invalid_request", message: `Unknown field "${key}".` },
        })
        return true
      }
    }
    const resOutcome = await work.updateFocusStep({
      taskId,
      action: body.action as FocusStepActionInput["action"],
      ...(typeof body.step === "number" ? { step: body.step } : {}),
      ...(typeof body.evidence === "string" ? { evidence: body.evidence } : {}),
      ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      ...(boundSessionId !== undefined ? { sessionId: boundSessionId } : {}),
      ...(boundAttempt !== undefined ? { attempt: boundAttempt } : {}),
      now: now(),
    })
    if (!resOutcome.ok || !resOutcome.value) {
      respond(statusForWorkRefusal(resOutcome.reason), {
        error: { kind: resOutcome.reason ?? "invalid_request", message: resOutcome.detail ?? "Focus step could not be updated." },
      })
      return true
    }
    respond(200, { task: projectSuperviseTask(resOutcome.value) })
    return true
  }

  // POST /work/tasks/:id/notes — append non-decision note only (`SRQ-RAT-203`)
  if (action === "notes" && req.method === "POST") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    if (body.kind === "decision" || body.approvalId !== undefined || body.contentHash !== undefined) {
      respond(403, { error: "forbidden" })
      return true
    }
    for (const key of Object.keys(body)) {
      if (!ALLOWED_NOTE_KEYS.has(key)) {
        respond(caller.access === "work" ? 403 : 400, {
          error: caller.access === "work" ? "forbidden" : { kind: "invalid_request", message: `Unknown field "${key}".` },
        })
        return true
      }
    }
    if (body.kind !== undefined) {
      if (typeof body.kind !== "string" || !(NON_DECISION_NOTE_KINDS as readonly string[]).includes(body.kind)) {
        respond(400, {
          error: {
            kind: "invalid_request",
            message: `Invalid note kind "${String(body.kind)}"; expected one of: ${NON_DECISION_NOTE_KINDS.join(", ")}.`,
          },
        })
        return true
      }
    }
    const resOutcome = await work.addTaskNote({
      taskId,
      text: body.text as string,
      ...(body.kind !== undefined ? { kind: body.kind as TaskNoteKind } : {}),
      now: now(),
    })
    if (!resOutcome.ok || !resOutcome.value) {
      respond(statusForWorkRefusal(resOutcome.reason), {
        error: { kind: resOutcome.reason ?? "invalid_request", message: resOutcome.detail ?? "Note could not be appended." },
      })
      return true
    }
    respond(200, { task: projectSuperviseTask(resOutcome.value) })
    return true
  }

  respond(caller.access === "full" ? 404 : 403, { error: caller.access === "full" ? "not found" : "forbidden" })
  return true
}
