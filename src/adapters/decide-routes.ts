import type { IncomingMessage, ServerResponse } from "node:http"
import { projectSuperviseTask } from "../core/supervise-view.js"
import { classifyTask, loadPredecessorClosure } from "../core/task-classification.js"
import { DECISION_CONTENT_HASH_RULE, findDecisionNote } from "../core/task-notes.js"
import type { WorkEngine } from "../core/work-engine.js"
import type { Store } from "../store/types.js"
import type { HttpAccess } from "./http-auth.js"
import { sendJson } from "./http-answer.js"
import {
  decodePathSegment,
  parseJsonObjectBody,
  resolveRouteTaskId,
  statusForWorkRefusal,
} from "./http-route-helpers.js"

/**
 * Decision routes under `/decide/*` (`SRQ-RAT-199`, `SRQ-RAT-202`, `SRQ-RAT-204`).
 *
 * Accessible only to `decide` and `full` tokens. Permits:
 * - `GET /decide/tasks/:id` (read one named task, optionally checking `(approvalId, contentHash)`)
 * - `POST /decide/tasks/check` (read staleness/state fields for a batch of named tasks)
 * - `POST /decide/tasks/:id/apply` (idempotently apply one approved decision to the named task)
 */

const URL_PARSE_BASE = "http://rattorney.invalid"
const MAX_CHECK_BATCH = 100
const ALLOWED_APPLY_KEYS = new Set([
  "approvalId",
  "contentHash",
  "noteText",
  "changes",
  "taskId",
])

/** Handle `/decide/*` routes. Returns `true` when the path starts with `/decide`. */
export async function handleDecideRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  access: HttpAccess,
  store: Store,
  work: WorkEngine,
  now: () => Date,
  extraHeaders: Record<string, string>,
): Promise<boolean> {
  if (route !== "/decide" && !route.startsWith("/decide/")) return false

  const respond = (status: number, body: unknown) => sendJson(res, status, body, extraHeaders, req)
  if (access === "none") {
    respond(401, { error: "unauthorized" })
    return true
  }
  if (access !== "decide" && access !== "full") {
    respond(403, { error: "forbidden" })
    return true
  }

  // POST /decide/tasks/check — batch staleness check across named tasks in one request
  if (route === "/decide/tasks/check" && req.method === "POST") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    for (const key of Object.keys(body)) {
      if (key !== "taskIds") {
        respond(400, { error: { kind: "invalid_request", message: `Unknown field "${key}" in batch check.` } })
        return true
      }
    }
    if (!Array.isArray(body.taskIds) || body.taskIds.length === 0) {
      respond(400, { error: { kind: "invalid_request", message: "taskIds must be a non-empty array of task ids." } })
      return true
    }
    if (body.taskIds.length > MAX_CHECK_BATCH) {
      respond(400, { error: { kind: "invalid_request", message: `At most ${MAX_CHECK_BATCH} tasks may be checked in one request.` } })
      return true
    }
    const entries: Array<Record<string, unknown>> = []
    for (const rawId of body.taskIds) {
      if (typeof rawId !== "string" || !rawId.trim()) {
        respond(400, { error: { kind: "invalid_request", message: "Every entry of taskIds must be a non-empty string." } })
        return true
      }
      const resolved = await resolveRouteTaskId(store, rawId)
      if (!resolved.ok) {
        entries.push({
          requestedId: rawId,
          found: false,
          reason: resolved.status === 409 ? "ambiguous" : "not-found",
          error: resolved.message,
        })
        continue
      }
      const stored = await store.getTask(resolved.id)
      if (!stored) {
        entries.push({
          requestedId: rawId,
          found: false,
          reason: "not-found",
          error: `Task ${rawId} does not exist.`,
        })
        continue
      }
      const nowMs = now().getTime()
      const closure = await loadPredecessorClosure(store, [stored.value])
      entries.push({
        requestedId: rawId,
        found: true,
        task: projectSuperviseTask(stored.value, classifyTask(stored.value, closure, nowMs), nowMs),
      })
    }
    respond(200, { generatedAt: now().toISOString(), tasks: entries })
    return true
  }

  if (!route.startsWith("/decide/tasks/")) {
    respond(access === "full" ? 404 : 403, { error: access === "full" ? "not found" : "forbidden" })
    return true
  }

  const parts = route.slice("/decide/tasks/".length).split("/")
  if (parts.length === 0 || parts.length > 2) {
    respond(access === "full" ? 404 : 403, { error: access === "full" ? "not found" : "forbidden" })
    return true
  }
  const rawTaskId = decodePathSegment(parts[0] ?? "")
  if (!rawTaskId) {
    respond(400, { error: { kind: "invalid_request", message: "Malformed task id encoding." } })
    return true
  }
  const action = parts[1]

  // GET /decide/tasks/:id — read one named task and optionally check decision arrival
  if (action === undefined && req.method === "GET") {
    const parsedUrl = new URL(req.url ?? route, URL_PARSE_BASE)
    const approvalIdRaw = parsedUrl.searchParams.get("approvalId")
    const contentHashRaw = parsedUrl.searchParams.get("contentHash")
    const checkingDecision = approvalIdRaw !== null || contentHashRaw !== null
    if (checkingDecision) {
      if (!approvalIdRaw?.trim() || !contentHashRaw || !DECISION_CONTENT_HASH_RULE.test(contentHashRaw)) {
        respond(400, {
          error: {
            kind: "invalid_request",
            message: "Decision arrival check requires non-empty approvalId and 64-character lowercase hex SHA-256 contentHash.",
          },
        })
        return true
      }
    }
    const resolved = await resolveRouteTaskId(store, rawTaskId)
    if (!resolved.ok) {
      respond(resolved.status, { error: resolved.message })
      return true
    }
    const stored = await store.getTask(resolved.id)
    if (!stored) {
      respond(404, { error: `Task ${rawTaskId} does not exist.` })
      return true
    }
    const task = stored.value
    const matchedNote = checkingDecision
      ? findDecisionNote(task.notes, approvalIdRaw!.trim(), contentHashRaw!)
      : undefined
    const nowMs = now().getTime()
    const closure = await loadPredecessorClosure(store, [task])
    respond(200, {
      generatedAt: new Date(nowMs).toISOString(),
      task: projectSuperviseTask(task, classifyTask(task, closure, nowMs), nowMs),
      ...(checkingDecision
        ? { decisionRecorded: matchedNote !== undefined, decisionNote: matchedNote ?? null }
        : {}),
    })
    return true
  }

  // POST /decide/tasks/:id/apply — idempotently apply one approved decision to one named task
  if (action === "apply" && req.method === "POST") {
    const body = await parseJsonObjectBody(req, respond)
    if (!body) return true
    for (const key of Object.keys(body)) {
      if (!ALLOWED_APPLY_KEYS.has(key)) {
        respond(403, { error: "forbidden" })
        return true
      }
    }
    const resolved = await resolveRouteTaskId(store, rawTaskId)
    if (!resolved.ok) {
      respond(resolved.status, { error: resolved.message })
      return true
    }
    if (body.taskId !== undefined) {
      if (typeof body.taskId !== "string" || !body.taskId.trim()) {
        respond(400, { error: { kind: "invalid_request", message: "taskId must be a non-empty string." } })
        return true
      }
      const bodyResolved = await resolveRouteTaskId(store, body.taskId)
      if (!bodyResolved.ok || bodyResolved.id !== resolved.id) {
        respond(403, { error: "forbidden" })
        return true
      }
    }
    if (body.changes !== undefined && (!body.changes || typeof body.changes !== "object" || Array.isArray(body.changes))) {
      respond(400, { error: { kind: "invalid_request", message: "changes must be a JSON object." } })
      return true
    }

    const outcome = await work.applyDecision({
      taskId: resolved.id,
      approvalId: body.approvalId,
      contentHash: body.contentHash,
      noteText: body.noteText,
      changes: (body.changes as Record<string, unknown> | undefined) ?? {},
      now: now(),
    })
    if (!outcome.ok || !outcome.value) {
      if (outcome.forbidden) {
        respond(403, { error: { kind: "forbidden", message: outcome.detail ?? "Decision change refused." } })
        return true
      }
      respond(statusForWorkRefusal(outcome.reason), {
        error: { kind: outcome.reason ?? "invalid_request", message: outcome.detail ?? "Decision could not be applied." },
      })
      return true
    }

    const nowMs = now().getTime()
    const closure = await loadPredecessorClosure(store, [outcome.value])
    respond(200, {
      applied: outcome.alreadyApplied !== true,
      alreadyApplied: outcome.alreadyApplied === true,
      task: projectSuperviseTask(outcome.value, classifyTask(outcome.value, closure, nowMs), nowMs),
      decisionNote: outcome.decisionNote ?? null,
    })
    return true
  }

  respond(access === "full" ? 404 : 403, { error: access === "full" ? "not found" : "forbidden" })
  return true
}
