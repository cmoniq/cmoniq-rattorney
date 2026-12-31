import type { IncomingMessage } from "node:http"
import { projectWorkerStatusView, validateWorkerStatusInput } from "../core/worker-status.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import type { Store } from "../store/types.js"
import { readBody } from "./http-answer.js"
import type { HttpAccess } from "./http-auth.js"
import { decodePathSegment, type JsonRespond } from "./http-route-helpers.js"

const MAX_WORKER_BODY_BYTES = 16 * 1024

/**
 * Handle `PUT /supervise/workers/:id` for `supervise` and `full` callers (`SRQ-RAT-230`).
 *
 * Enforces the 16 KiB body limit, strict payload allowlist, server-stamped `heartbeatAt`,
 * and overwritable storage in the shared rattorney store.
 */
export async function handleSuperviseWorkerWriteRoute(
  req: IncomingMessage,
  route: string,
  access: HttpAccess,
  store: Store,
  now: () => Date,
  respond: JsonRespond,
): Promise<boolean> {
  if (route !== "/supervise/workers" && !route.startsWith("/supervise/workers/")) return false

  if (req.method !== "PUT") {
    respond(access === "supervise" ? 403 : 405, {
      error: access === "supervise" ? "forbidden" : "method not allowed",
    })
    return true
  }

  const tail = route.startsWith("/supervise/workers/") ? route.slice("/supervise/workers/".length) : ""
  if (!tail || tail.includes("/")) {
    respond(access === "supervise" ? 403 : 404, {
      error: access === "supervise" ? "forbidden" : "not found",
    })
    return true
  }

  const workerId = decodePathSegment(tail)
  if (!workerId) {
    respond(400, { error: { kind: "invalid_request", message: "Malformed worker id encoding." } })
    return true
  }

  const raw = await readBody(req)
  if (!raw.ok || Buffer.byteLength(raw.text, "utf8") > MAX_WORKER_BODY_BYTES) {
    respond(413, {
      error: {
        kind: "invalid_request",
        message: `Worker status payload exceeds maximum size of ${MAX_WORKER_BODY_BYTES} bytes.`,
      },
    })
    return true
  }
  if (!raw.text.trim()) {
    respond(400, { error: { kind: "invalid_request", message: "Request body must be a JSON object." } })
    return true
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.text)
  } catch {
    respond(400, { error: { kind: "invalid_request", message: "Parse error: invalid JSON." } })
    return true
  }

  const moment = now()
  const checked = validateWorkerStatusInput(workerId, parsed, moment)
  if (!checked.ok) {
    if (checked.violations.length > 0) reportInputRefusals(checked.violations)
    respond(400, { error: { kind: "invalid_request", message: checked.detail } })
    return true
  }

  const saved = await store.putWorkerStatus(checked.worker)
  respond(200, {
    worker: projectWorkerStatusView(saved, moment.getTime()),
  })
  return true
}
