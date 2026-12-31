import type { IncomingMessage } from "node:http"
import { projectSuperviseTask } from "../core/supervise-view.js"
import type { WorkEngine } from "../core/work-engine.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import type { Store } from "../store/types.js"
import type { HttpAccess } from "./http-auth.js"
import {
  decodePathSegment,
  parseJsonObjectBody,
  resolveRouteTaskId,
  statusForWorkRefusal,
  type JsonRespond,
} from "./http-route-helpers.js"

const URL_PARSE_BASE = "http://rattorney.invalid"
const ALLOWED_LINK_META_KEYS = new Set(["sessionId", "attempt", "force"])

/**
 * Supervision task link routes under `/supervise/tasks/:id/links/:key` (`SRQ-RAT-229`).
 *
 * Authorized strictly for `supervise` and `full` tokens:
 * - `PUT /supervise/tasks/:id/links/:key` — idempotent key upsert
 * - `DELETE /supervise/tasks/:id/links/:key` — remove link by key
 */
export async function handleSuperviseTaskLinkRoute(
  req: IncomingMessage,
  rawTaskId: string,
  rawLinkKey: string,
  access: HttpAccess,
  store: Store,
  work: WorkEngine,
  now: () => Date,
  respond: JsonRespond,
): Promise<true> {
  if (req.method !== "PUT" && req.method !== "DELETE") {
    respond(access === "supervise" ? 403 : 405, {
      error: access === "supervise" ? "forbidden" : "method not allowed",
    })
    return true
  }
  const linkKey = decodePathSegment(rawLinkKey)
  if (!linkKey) {
    respond(400, { error: { kind: "invalid_request", message: "Malformed link key encoding." } })
    return true
  }
  const resolved = await resolveRouteTaskId(store, rawTaskId)
  if (!resolved.ok) {
    respond(resolved.status, { error: resolved.message })
    return true
  }
  const taskId = resolved.id

  if (req.method === "DELETE") {
    const parsedUrl = new URL(req.url ?? "/", URL_PARSE_BASE)
    const body = await parseJsonObjectBody(req, respond, { allowEmpty: true })
    if (!body) return true
    const sessionId =
      typeof body.sessionId === "string"
        ? body.sessionId
        : (parsedUrl.searchParams.get("sessionId") ?? parsedUrl.searchParams.get("session") ?? undefined)
    const attemptRaw =
      typeof body.attempt === "number"
        ? body.attempt
        : parsedUrl.searchParams.has("attempt")
          ? Number(parsedUrl.searchParams.get("attempt"))
          : undefined
    const force =
      body.force === true ||
      parsedUrl.searchParams.get("force") === "1" ||
      parsedUrl.searchParams.get("force") === "true"
    const res = await work.removeTaskLink(taskId, linkKey, {
      ...(sessionId ? { sessionId } : {}),
      ...(typeof attemptRaw === "number" && Number.isFinite(attemptRaw) ? { attempt: attemptRaw } : {}),
      ...(force ? { force: true } : {}),
      now: now(),
    })
    if (!res.ok || !res.value) {
      if (res.violations?.length) reportInputRefusals(res.violations)
      respond(statusForWorkRefusal(res.reason), {
        error: { kind: res.reason ?? "invalid_request", message: res.detail ?? "External link could not be removed." },
      })
      return true
    }
    respond(200, { task: projectSuperviseTask(res.value) })
    return true
  }

  // PUT /supervise/tasks/:id/links/:key
  const body = await parseJsonObjectBody(req, respond)
  if (!body) return true
  const linkPayload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (!ALLOWED_LINK_META_KEYS.has(key)) linkPayload[key] = value
  }
  const res = await work.upsertTaskLink(taskId, linkPayload, {
    pathKey: linkKey,
    ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
    ...(typeof body.attempt === "number" ? { attempt: body.attempt } : {}),
    ...(body.force === true ? { force: true } : {}),
    now: now(),
  })
  if (!res.ok || !res.value) {
    if (res.violations?.length) reportInputRefusals(res.violations)
    respond(statusForWorkRefusal(res.reason), {
      error: { kind: res.reason ?? "invalid_request", message: res.detail ?? "External link could not be saved." },
    })
    return true
  }
  respond(200, { task: projectSuperviseTask(res.value) })
  return true
}
