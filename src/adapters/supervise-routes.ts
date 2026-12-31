import type { IncomingMessage, ServerResponse } from "node:http"
import {
  buildSuperviseActiveProjects,
  buildSuperviseIncidents,
  buildSuperviseOverview,
  buildSuperviseTask,
  buildSuperviseTasks,
  buildSuperviseWorkers,
} from "../core/supervise-view.js"
import type { WorkEngine } from "../core/work-engine.js"
import { EFFECTIVE_TASK_STATUSES, isEffectiveTaskStatus, type EffectiveTaskStatus } from "../core/task-classification.js"
import { validateHandoffToFilter, validateHostFilter } from "../core/task-handoff.js"
import { ALL_TASK_STATUSES, type IncidentStatus, type TaskStatus } from "../core/work-model.js"
import type { Store } from "../store/types.js"
import type { HttpAccess } from "./http-auth.js"
import { sendJson } from "./http-answer.js"
import { handleSuperviseWriteRoute } from "./supervise-write-routes.js"

const URL_PARSE_BASE = "http://rattorney.invalid"
const VALID_INCIDENT_STATUSES: readonly IncidentStatus[] = [
  "open",
  "investigating",
  "mitigated",
  "resolved",
]

function parseCsvList(raw: string | null): string[] | undefined {
  if (raw === null) return undefined
  const items = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  return items.length > 0 ? items : undefined
}

function parseBoolParam(raw: string | null): boolean | "invalid" {
  if (raw === null) return false
  const normalized = raw.trim().toLowerCase()
  if (normalized === "1" || normalized === "true") return true
  if (normalized === "0" || normalized === "false") return false
  return "invalid"
}

/**
 * Handle `/supervise/*` routes (`SRQ-RAT-199`, `SRQ-RAT-200`, `SRQ-RAT-201`).
 *
 * Returns `true` if the route is under `/supervise` and was handled; `false` otherwise.
 * Enforces `401` for unauthenticated callers and `403` for tokens whose scope does not cover
 * the requested supervision route or HTTP method, without ever naming valid tokens or scopes.
 */
export async function handleSuperviseRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  access: HttpAccess,
  store: Store,
  work: WorkEngine,
  now: () => Date,
  extraHeaders: Record<string, string>,
): Promise<boolean> {
  if (route !== "/supervise" && !route.startsWith("/supervise/")) return false

  const respond = (status: number, body: unknown) => sendJson(res, status, body, extraHeaders, req)
  if (access === "none") {
    respond(401, { error: "unauthorized" })
    return true
  }
  if (access !== "supervise-read" && access !== "supervise" && access !== "full") {
    respond(403, { error: "forbidden" })
    return true
  }

  if (req.method !== "GET") {
    return await handleSuperviseWriteRoute(req, route, access, store, work, now, respond)
  }

  const parsedUrl = new URL(req.url ?? route, URL_PARSE_BASE)

  if (route === "/supervise/tasks") {
    const project = parsedUrl.searchParams.get("project")?.trim() || undefined
    const chain = parsedUrl.searchParams.get("chain")?.trim() || undefined
    const rawStatuses = parseCsvList(parsedUrl.searchParams.get("status"))
    let statuses: TaskStatus[] | undefined
    if (rawStatuses) {
      const invalid = rawStatuses.filter((s) => !(ALL_TASK_STATUSES as readonly string[]).includes(s))
      if (invalid.length > 0) {
        respond(400, {
          error: {
            kind: "invalid_request",
            message: `Invalid task status filter: ${invalid.join(", ")}.`,
          },
        })
        return true
      }
      statuses = rawStatuses as TaskStatus[]
    }
    const rawEffective = parseCsvList(parsedUrl.searchParams.get("effective"))
    let effectiveStatuses: EffectiveTaskStatus[] | undefined
    if (rawEffective) {
      const invalid = rawEffective.filter((s) => !isEffectiveTaskStatus(s))
      if (invalid.length > 0) {
        respond(400, {
          error: {
            kind: "invalid_request",
            message: `Invalid effective task status filter: ${invalid.join(", ")}. Valid values: ${EFFECTIVE_TASK_STATUSES.join(", ")}.`,
          },
        })
        return true
      }
      effectiveStatuses = rawEffective as EffectiveTaskStatus[]
    }
    const tags = parseCsvList(parsedUrl.searchParams.get("tags"))
    const ready = parseBoolParam(parsedUrl.searchParams.get("ready"))
    if (ready === "invalid") {
      respond(400, {
        error: {
          kind: "invalid_request",
          message: "Invalid ready parameter; expected 1, true, 0, or false.",
        },
      })
      return true
    }
    const sinceRaw = parsedUrl.searchParams.get("since")
    const updatedSinceMs = sinceRaw === null ? undefined : Date.parse(sinceRaw)
    if (Number.isNaN(updatedSinceMs)) {
      respond(400, {
        error: { kind: "invalid_request", message: "Invalid since parameter; expected an ISO 8601 moment." },
      })
      return true
    }
    const rawHandoffTo =
      parsedUrl.searchParams.get("handoffTo") ?? parsedUrl.searchParams.get("handoff_to")
    const handoffTo = rawHandoffTo !== null ? validateHandoffToFilter(rawHandoffTo) : { ok: true as const }
    if (!handoffTo.ok) {
      respond(400, { error: { kind: "invalid_request", message: handoffTo.detail } })
      return true
    }
    const rawHost = parsedUrl.searchParams.get("host")
    const host = rawHost !== null ? validateHostFilter(rawHost) : { ok: true as const }
    if (!host.ok) {
      respond(400, { error: { kind: "invalid_request", message: host.detail } })
      return true
    }
    const sessionId = parsedUrl.searchParams.get("session")?.trim() || undefined
    const view = await buildSuperviseTasks(store, {
      ...(project ? { project } : {}),
      ...(chain ? { chain } : {}),
      ...(statuses ? { statuses } : {}),
      ...(effectiveStatuses ? { effectiveStatuses } : {}),
      ...(tags ? { tags } : {}),
      ...(handoffTo.value ? { handoffTo: handoffTo.value } : {}),
      ...(host.value ? { host: host.value } : {}),
      ...(ready ? { readyOnly: true } : {}),
      ...(sessionId ? { sessionId } : {}),
      origin: "http",
      ...(updatedSinceMs !== undefined ? { updatedSinceMs } : {}),
      now: now(),
    })
    respond(200, view)
    return true
  }

  if (route.startsWith("/supervise/tasks/")) {
    const tail = route.slice("/supervise/tasks/".length)
    if (!tail || tail.includes("/")) {
      respond(access === "full" ? 404 : 403, {
        error: access === "full" ? "not found" : "forbidden",
      })
      return true
    }
    let taskId: string
    try {
      taskId = decodeURIComponent(tail)
    } catch {
      respond(400, { error: { kind: "invalid_request", message: "Malformed task id encoding." } })
      return true
    }
    const sessionId = parsedUrl.searchParams.get("session")?.trim() || undefined
    const found = await buildSuperviseTask(store, taskId, now(), sessionId)
    if (!found.ok) {
      respond(found.kind === "ambiguous" ? 409 : 404, { error: found.detail })
      return true
    }
    respond(200, { generatedAt: found.generatedAt, task: found.task })
    return true
  }

  if (route === "/supervise/incidents") {
    const project = parsedUrl.searchParams.get("project")?.trim() || undefined
    const statusRaw = parsedUrl.searchParams.get("status")?.trim() || undefined
    if (statusRaw && !(VALID_INCIDENT_STATUSES as readonly string[]).includes(statusRaw)) {
      respond(400, {
        error: {
          kind: "invalid_request",
          message: `Invalid incident status filter: ${statusRaw}.`,
        },
      })
      return true
    }
    const tags = parseCsvList(parsedUrl.searchParams.get("tags"))
    const view = await buildSuperviseIncidents(store, {
      ...(project ? { project } : {}),
      ...(statusRaw ? { status: statusRaw as IncidentStatus } : {}),
      ...(tags ? { tags } : {}),
    })
    respond(200, view)
    return true
  }

  if (route === "/supervise/workers") {
    respond(200, await buildSuperviseWorkers(store, now()))
    return true
  }

  if (route === "/supervise/projects/active") {
    respond(200, await buildSuperviseActiveProjects(store))
    return true
  }

  if (route === "/supervise/overview") {
    respond(200, await buildSuperviseOverview(store))
    return true
  }

  respond(access === "full" ? 404 : 403, {
    error: access === "full" ? "not found" : "forbidden",
  })
  return true
}
