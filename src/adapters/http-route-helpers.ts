import type { IncomingMessage } from "node:http"
import { isShortTaskId, resolveTaskId, ShortTaskIdError } from "../core/task-short-id.js"
import type { WorkRefusal } from "../core/work-outcome.js"
import type { Store } from "../store/types.js"
import { readBody } from "./http-answer.js"

/**
 * Shared request-parsing, task-ID resolution, and error-status helpers for the narrow
 * HTTP route handlers (`/supervise`, `/decide`, `/work`).
 */

export type JsonRespond = (status: number, body: unknown) => void

/** Parse a JSON object request body, responding with 413 or 400 on failure. */
export async function parseJsonObjectBody(
  req: IncomingMessage,
  respond: JsonRespond,
  options: { readonly allowEmpty?: boolean } = {},
): Promise<Record<string, unknown> | undefined> {
  const raw = await readBody(req)
  if (!raw.ok) {
    respond(413, { error: { kind: "invalid_request", message: "The request body is too large." } })
    return undefined
  }
  if (!raw.text.trim()) {
    if (options.allowEmpty) return {}
    respond(400, { error: { kind: "invalid_request", message: "Request body must be a JSON object." } })
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.text)
  } catch {
    respond(400, { error: { kind: "invalid_request", message: "Parse error: invalid JSON." } })
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    respond(400, { error: { kind: "invalid_request", message: "Request body must be a JSON object." } })
    return undefined
  }
  return parsed as Record<string, unknown>
}

/** Safely decode a single URL path segment. */
export function decodePathSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim()
    return decoded.length > 0 ? decoded : undefined
  } catch {
    return undefined
  }
}

export type ResolvedRouteTaskId =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly status: 400 | 404 | 409; readonly message: string }

/** Resolve a full task ID or short ID (`t-xxxxxx`) from a route segment or payload field. */
export async function resolveRouteTaskId(
  store: Store,
  rawId: string,
): Promise<ResolvedRouteTaskId> {
  const trimmed = rawId.trim()
  if (!trimmed) {
    return { ok: false, status: 400, message: "Task id must be a non-empty string." }
  }
  if (!isShortTaskId(trimmed)) {
    return { ok: true, id: trimmed }
  }
  try {
    const resolved = await resolveTaskId(store, trimmed)
    return { ok: true, id: resolved }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    const isAmbiguous = err instanceof ShortTaskIdError && detail.includes(" names ")
    return { ok: false, status: isAmbiguous ? 409 : 404, message: detail }
  }
}

/** Map a `WorkRefusal` reason to the appropriate HTTP status code. */
export function statusForWorkRefusal(reason: WorkRefusal | undefined): number {
  if (reason === "not-found") return 404
  if (reason === "invalid-target") return 400
  if (
    reason === "vetoed" ||
    reason === "closed" ||
    reason === "blocked" ||
    reason === "leased" ||
    reason === "fenced" ||
    reason === "expired" ||
    reason === "conflict" ||
    reason === "verification-incomplete" ||
    reason === "focus-incomplete" ||
    reason === "missing-capabilities" ||
    reason === "unvalidated-request" ||
    reason === "unlanded"
  ) {
    return 409
  }
  return 400
}
