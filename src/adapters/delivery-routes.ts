import type { IncomingMessage, ServerResponse } from "node:http"
import { recordMergedPrDelivery } from "../core/task-delivery.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Store } from "../store/types.js"
import type { HttpAccess } from "./http-auth.js"
import { readBody, sendJson } from "./http-answer.js"

const MERGED_DELIVERY_RE = /^(\/supervise)?\/tasks\/([^/]+)\/delivery\/merged$/

/**
 * Handle `POST /tasks/:id/delivery/merged` (`SRQ-RAT-205`) and the same record under
 * `/supervise/tasks/:id/delivery/merged` (`SRQ-RAT-201`).
 *
 * Records the ordered oldest-first base-branch commits of a merged pull request on a task's
 * delivery record (for merge commits, rebases, or squashes in Forgejo). The `supervise` token
 * reaches only the route under `/supervise`; every other narrow token is refused on both (`403`),
 * and so is an unauthenticated caller (`401`).
 */
export async function handleTaskDeliveryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  access: HttpAccess,
  store: Store,
  extraHeaders: Record<string, string>,
): Promise<boolean> {
  const match = MERGED_DELIVERY_RE.exec(route)
  if (!match) return false

  const respond = (status: number, body: unknown) => sendJson(res, status, body, extraHeaders, req)
  if (access === "none") {
    respond(401, { error: "unauthorized" })
    return true
  }
  const underSupervise = match[1] !== undefined
  if (access !== "full" && !(underSupervise && access === "supervise")) {
    respond(403, { error: "forbidden" })
    return true
  }
  if (req.method !== "POST") {
    respond(405, { error: "method not allowed" })
    return true
  }

  let taskId: string
  try {
    taskId = decodeURIComponent(match[2] ?? "")
  } catch {
    respond(400, { error: { kind: "invalid_request", message: "Malformed task id encoding." } })
    return true
  }

  const rawBody = await readBody(req)
  if (!rawBody.ok) {
    respond(413, { error: { kind: "invalid_request", message: "The request body is too large." } })
    return true
  }

  let payload: unknown
  try {
    payload = rawBody.text.trim() ? JSON.parse(rawBody.text) : null
  } catch {
    respond(400, { error: { kind: "invalid_request", message: "Parse error: invalid JSON." } })
    return true
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    respond(400, { error: { kind: "invalid_request", message: "Request body must be a JSON object." } })
    return true
  }
  const obj = payload as Record<string, unknown>

  const outcome = await recordMergedPrDelivery(store, {
    taskId,
    landedCommits: obj["landedCommits"] as readonly unknown[],
    ...(obj["landedSha"] !== undefined ? { landedSha: obj["landedSha"] as string } : {}),
    ...(typeof obj["branch"] === "string" ? { branch: obj["branch"] } : {}),
    ...(typeof obj["worktree"] === "string" ? { worktree: obj["worktree"] } : {}),
    ...(obj["headSha"] !== undefined ? { headSha: obj["headSha"] as string } : {}),
    ...(obj["prNumber"] !== undefined ? { prNumber: obj["prNumber"] as number } : {}),
    ...(typeof obj["sessionId"] === "string" ? { sessionId: obj["sessionId"] } : {}),
  })
  if (!outcome.ok || !outcome.value) {
    const status =
      outcome.reason === "not-found" ? 404 : outcome.reason === "conflict" ? 409 : 400
    respond(status, { error: { kind: outcome.reason ?? "invalid_request", message: outcome.detail ?? "Delivery update refused." } })
    return true
  }

  respond(200, {
    taskId: outcome.value.id,
    shortId: deriveShortTaskId(outcome.value.id),
    delivery: outcome.value.delivery,
  })
  return true
}
