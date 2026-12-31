import type { IncomingMessage, ServerResponse } from "node:http"
import { ShortTaskIdError } from "../core/task-short-id.js"
import { validateTaskHandoffInput, type TaskHandoffInput } from "../core/task-handoff.js"
import { WorkEngine, type WorkOutcome } from "../core/work-engine.js"
import { isTerminalStatus, type Task, type TaskStatus } from "../core/work-model.js"
import { UI_HANDOFF_CLEARED, UI_HANDOFF_UPDATED, UI_REFUSED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import type { Store } from "../store/types.js"
import type { SiblingCockpits } from "./cockpit-links.js"
import { sendJson, sendStoreUnavailable } from "./http-helpers.js"
import type { LauncherInfo } from "./ide-launcher.js"
import { validateLaunchRequest } from "./launch-guard.js"
import type { UiTaskCache } from "./task-cache.js"
import { buildTaskDetail } from "./task-overview-model.js"

const MAX_HANDOFF_BODY_BYTES = 16 * 1024
const HANDOFF_ALLOWED_METHODS = "POST, DELETE"
const ALLOWED_POST_KEYS: ReadonlySet<string> = new Set(["to", "summary", "host", "after", "note", "status"])
const ALLOWED_HANDOFF_STATUSES: ReadonlySet<string> = new Set(["open", "backlog", "blocked"])

/** Synthetic session identifier recorded on narrow UI handoff updates (non-IDE origin). */
export const UI_HANDOFF_SESSION_ID = "rattorney-ui"

export interface HandoffRouteDeps {
  readonly store: Store
  readonly taskCache: UiTaskCache
  readonly getBoundPort: () => number
  readonly csrfToken: string
  readonly now: () => number
  readonly localHost: string
  readonly readCockpits: () => SiblingCockpits
  readonly readLauncherInfo: () => LauncherInfo
  readonly env?: NodeJS.ProcessEnv
}

type ParsedHandoffBody =
  | {
      readonly ok: true
      readonly handoff: TaskHandoffInput
      readonly note?: string
      readonly status?: TaskStatus
    }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

function parseHandoffTaskKey(pathname: string): string | undefined {
  if (!pathname.startsWith("/api/tasks/") || !pathname.endsWith("/handoff")) return undefined
  const inner = pathname.slice("/api/tasks/".length, pathname.length - "/handoff".length)
  if (!inner || inner.includes("/")) return undefined
  return inner
}

async function readHandoffJsonBody(req: IncomingMessage): Promise<ParsedHandoffBody> {
  return await new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finish = (result: ParsedHandoffBody): void => {
      if (done) return
      done = true
      resolveBody(result)
    }

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      total += buf.length
      if (total > MAX_HANDOFF_BODY_BYTES) {
        finish({
          ok: false,
          status: 413,
          error: "payload_too_large",
          detail: "Handoff request body exceeds 16 KiB.",
        })
        req.resume()
        return
      }
      chunks.push(buf)
    })

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim()
      if (!raw) {
        finish({
          ok: false,
          status: 400,
          error: "invalid_body",
          detail: "Handoff request requires a JSON body with `to` and `summary`.",
        })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json", detail: "Handoff request body is not valid JSON." })
        return
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish({ ok: false, status: 400, error: "invalid_body", detail: "Handoff request body must be a JSON object." })
        return
      }
      const record = parsed as Record<string, unknown>
      const unknownKeys = Object.keys(record).filter((key) => record[key] !== undefined && !ALLOWED_POST_KEYS.has(key))
      if (unknownKeys.length > 0) {
        finish({
          ok: false,
          status: 400,
          error: "unknown_fields",
          detail: `Unsupported field(s) on UI handoff request: ${unknownKeys.join(", ")}. Allowed fields: to, summary, host, after, note, status.`,
        })
        return
      }

      const handoffCandidate: Record<string, unknown> = {
        to: record.to,
        summary: record.summary,
        ...(record.host !== undefined ? { host: record.host } : {}),
        ...(record.after !== undefined ? { after: record.after } : {}),
      }
      const validated = validateTaskHandoffInput(handoffCandidate)
      if (!validated.ok) {
        finish({ ok: false, status: 400, error: "invalid_handoff", detail: validated.detail })
        return
      }

      let note: string | undefined
      if (record.note !== undefined) {
        if (typeof record.note !== "string" || record.note.trim().length === 0) {
          finish({
            ok: false,
            status: 400,
            error: "invalid_note",
            detail: "Field `note` must be a non-empty string when provided.",
          })
          return
        }
        note = record.note.trim()
      }

      let status: TaskStatus | undefined
      if (record.status !== undefined) {
        if (typeof record.status !== "string" || !ALLOWED_HANDOFF_STATUSES.has(record.status.trim())) {
          finish({
            ok: false,
            status: 400,
            error: "invalid_status",
            detail: `Invalid target status "${String(record.status)}". Allowed statuses: open, backlog, blocked.`,
          })
          return
        }
        status = record.status.trim() as TaskStatus
      }

      finish({
        ok: true,
        handoff: validated.value,
        ...(note !== undefined ? { note } : {}),
        ...(status !== undefined ? { status } : {}),
      })
    })

    req.on("error", (err) => {
      finish({ ok: false, status: 400, error: "read_error", detail: err.message })
    })
  })
}

function httpStatusForOutcome(outcome: WorkOutcome<Task>): { readonly status: number; readonly error: string } {
  switch (outcome.reason) {
    case "not-found":
      return { status: 404, error: "task_not_found" }
    case "fenced":
    case "leased":
    case "conflict":
      return { status: 409, error: "task_fenced" }
    default:
      return { status: 400, error: "invalid_handoff" }
  }
}

function logUiRefusal(method: string, pathname: string, status: number, error: string, detail: string, taskId?: string): void {
  getLogger().warn(`UI handoff action refused (${status} ${error}): ${detail}`, {
    event: UI_REFUSED,
    method,
    path: pathname,
    status,
    error,
    ...(taskId ? { cmon_task: taskId } : {}),
  })
}

/**
 * Handle narrow CSRF-guarded structured-handoff routes (`SRQ-RAT-214`):
 * - `POST /api/tasks/:id/handoff` — record or update structured handoff (and release expired lease if ongoing)
 * - `DELETE /api/tasks/:id/handoff` — clear active structured handoff
 * All other store mutation paths stay `405` in `server.ts`.
 */
export async function handleHandoffRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: HandoffRouteDeps,
): Promise<boolean> {
  const rawKey = parseHandoffTaskKey(pathname)
  if (rawKey === undefined) return false

  const method = (req.method ?? "GET").toUpperCase()
  if (method !== "POST" && method !== "DELETE") {
    logUiRefusal(method, pathname, 405, "method_not_allowed", `Method ${method} is not allowed on ${pathname}.`)
    sendJson(res, 405, { error: "method_not_allowed", allow: ["POST", "DELETE"] }, method === "HEAD", {
      Allow: HANDOFF_ALLOWED_METHODS,
    })
    return true
  }

  const guard = validateLaunchRequest(req, deps.getBoundPort(), deps.csrfToken)
  if (!guard.ok) {
    logUiRefusal(method, pathname, guard.status, guard.error, guard.detail)
    sendJson(res, guard.status, { error: guard.error, detail: guard.detail }, false)
    return true
  }

  let taskKey: string
  try {
    taskKey = decodeURIComponent(rawKey)
  } catch {
    logUiRefusal(method, pathname, 400, "invalid_task_id", "Task identifier is not valid URI encoding.")
    sendJson(res, 400, { error: "invalid_task_id", detail: "Task identifier is not valid URI encoding." }, false)
    return true
  }

  try {
    const ctx = await deps.taskCache.getTaskWithContext(taskKey)
    if (!ctx) {
      const detail = `No task found for "${taskKey}".`
      logUiRefusal(method, pathname, 404, "task_not_found", detail)
      sendJson(res, 404, { error: "task_not_found", detail }, false)
      return true
    }

    const engine = new WorkEngine(deps.store, undefined, { ...(deps.env ? { env: deps.env } : {}) })
    const nowDate = new Date(deps.now())

    if (method === "POST") {
      const parsed = await readHandoffJsonBody(req)
      if (!parsed.ok) {
        logUiRefusal(method, pathname, parsed.status, parsed.error, parsed.detail, ctx.task.id)
        sendJson(res, parsed.status, { error: parsed.error, detail: parsed.detail }, false)
        return true
      }

      // Never pass `force: true` from the browser (`SRQ-RAT-214`): active live leases stay fenced (`409`),
      // while unclaimed tasks and expired-lease `ongoing` tasks hand off cleanly through `WorkEngine`.
      const outcome = await engine.handoffTask({
        taskId: ctx.task.id,
        handoff: parsed.handoff,
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        sessionId: UI_HANDOFF_SESSION_ID,
        now: nowDate,
      })
      if (!outcome.ok || !outcome.value) {
        const mapped = httpStatusForOutcome(outcome)
        const detail = outcome.detail ?? "Could not record structured handoff."
        logUiRefusal(method, pathname, mapped.status, mapped.error, detail, ctx.task.id)
        sendJson(res, mapped.status, { error: mapped.error, detail }, false)
        return true
      }

      deps.taskCache.upsertLocalTask(outcome.value)
      const snapshot = await deps.taskCache.getSnapshot()
      getLogger().info(`UI recorded structured handoff (${parsed.handoff.to}) on ${ctx.task.id}`, {
        event: UI_HANDOFF_UPDATED,
        cmon_task: ctx.task.id,
        handoff_to: parsed.handoff.to,
        ...(parsed.handoff.host ? { handoff_host: parsed.handoff.host } : {}),
      })
      sendJson(
        res,
        200,
        {
          ok: true,
          ...buildTaskDetail(outcome.value, snapshot.tasks, deps.now()),
          ...(outcome.concludedStaleRequests?.length ? { concludedStaleRequests: outcome.concludedStaleRequests } : {}),
          ...(outcome.openLinkedRequests?.length ? { openLinkedRequests: outcome.openLinkedRequests } : {}),
          localHost: deps.localHost,
          cockpits: deps.readCockpits(),
          launcher: deps.readLauncherInfo(),
        },
        false,
        {},
        req.headers["accept-encoding"],
      )
      return true
    }

    // DELETE /api/tasks/:id/handoff — clear active structured handoff
    if (isTerminalStatus(ctx.task.status)) {
      const detail = `Task ${ctx.task.id} is ${ctx.task.status} (terminal) and cannot clear a structured handoff.`
      logUiRefusal(method, pathname, 400, "invalid_target", detail, ctx.task.id)
      sendJson(res, 400, { error: "invalid_target", detail }, false)
      return true
    }

    const outcome = await engine.updateTask(
      ctx.task.id,
      { handoff: null },
      { sessionId: UI_HANDOFF_SESSION_ID, now: nowDate },
    )
    if (!outcome.ok || !outcome.value) {
      const mapped = httpStatusForOutcome(outcome)
      const detail = outcome.detail ?? "Could not clear structured handoff."
      logUiRefusal(method, pathname, mapped.status, mapped.error, detail, ctx.task.id)
      sendJson(res, mapped.status, { error: mapped.error, detail }, false)
      return true
    }

    deps.taskCache.upsertLocalTask(outcome.value)
    const snapshot = await deps.taskCache.getSnapshot()
    getLogger().info(`UI cleared structured handoff on ${ctx.task.id}`, {
      event: UI_HANDOFF_CLEARED,
      cmon_task: ctx.task.id,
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
    return true
  } catch (err) {
    if (err instanceof ShortTaskIdError) {
      const ambiguous = /names \d+ tasks/.test(err.message)
      const status = ambiguous ? 409 : 404
      const error = ambiguous ? "ambiguous_task_id" : "task_not_found"
      logUiRefusal(method, pathname, status, error, err.message)
      sendJson(res, status, { error, detail: err.message }, false)
      return true
    }
    sendStoreUnavailable(res, err, false)
    return true
  }
}
