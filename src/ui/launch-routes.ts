import type { IncomingMessage, ServerResponse } from "node:http"
import type { MessageRecord } from "../core/model.js"
import { ShortTaskIdError } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import { sendJson, sendStoreUnavailable } from "./http-helpers.js"
import { launchTasksInIde, type IdeLauncherOptions } from "./ide-launcher.js"
import { isLaunchEffort, isLaunchIdeId, isLaunchMode } from "./launch-args.js"
import { readLaunchJsonBody, validateLaunchRequest } from "./launch-guard.js"
import type { LaunchOptionsResponse, LaunchQuotapusSummary } from "./launch-quotapus.js"
import { normalizeSessionIdeId, readResumeSessionBody, resumeSessionInIde } from "./launch-session.js"

export interface LaunchRouteDeps {
  readonly getBoundPort: () => number
  readonly csrfToken: string
  readonly launcherOptions: IdeLauncherOptions
  readonly getTaskForLaunch: (taskId: string) => Promise<Task | undefined>
  readonly getAllTasksForLaunch?: () => Promise<readonly Task[]>
  readonly getSessionMessages?: (sessionId: string) => Promise<readonly MessageRecord[]>
  readonly now?: () => number
  readonly inspectLaunchOptions: (forceRefresh: boolean) => Promise<LaunchOptionsResponse>
  readonly inspectQuotapus?: (forceRefresh: boolean) => Promise<LaunchQuotapusSummary>
}

/** Handle `GET /api/launch/options` and `POST /api/launch` cleanly outside `server.ts`. */
export async function handleLaunchRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  parsedUrl: URL,
  deps: LaunchRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase()

  if (pathname === "/api/quotapus") {
    const headOnly = method === "HEAD"
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed", allow: ["GET", "HEAD"] }, false, { Allow: "GET, HEAD" })
      return true
    }
    const forceRefresh = parsedUrl.searchParams.get("refresh") === "1"
    const quotapus = deps.inspectQuotapus
      ? await deps.inspectQuotapus(forceRefresh)
      : (await deps.inspectLaunchOptions(forceRefresh)).quotapus
    sendJson(res, 200, { readOnly: true, quotapus }, headOnly, {}, req.headers["accept-encoding"])
    return true
  }

  if (pathname === "/api/launch/options") {
    const headOnly = method === "HEAD"
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed", allow: ["GET", "HEAD"] }, false, { Allow: "GET, HEAD" })
      return true
    }
    const forceRefresh = parsedUrl.searchParams.get("refresh") === "1"
    const payload = await deps.inspectLaunchOptions(forceRefresh)
    sendJson(res, 200, payload, headOnly, {}, req.headers["accept-encoding"])
    return true
  }

  if (pathname === "/api/launch/session") {
    if (method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed", allow: ["POST"] }, method === "HEAD", { Allow: "POST" })
      return true
    }
    const guard = validateLaunchRequest(req, deps.getBoundPort(), deps.csrfToken)
    if (!guard.ok) {
      sendJson(res, guard.status, { error: guard.error, detail: guard.detail }, false)
      return true
    }
    const body = await readResumeSessionBody(req)
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error, detail: body.detail }, false)
      return true
    }
    try {
      const messages = deps.getSessionMessages ? await deps.getSessionMessages(body.sessionId) : []
      if (deps.getSessionMessages && messages.length === 0) {
        sendJson(res, 404, { error: "session_not_found", detail: `No session found for "${body.sessionId}".` }, false)
        return true
      }
      const latestWithMeta = [...messages].reverse().find((m) => m.ide || m.repo) ?? messages[messages.length - 1]
      const ideId = normalizeSessionIdeId(body.ide) ?? normalizeSessionIdeId(latestWithMeta?.ide)
      if (!ideId) {
        sendJson(
          res,
          400,
          { error: "unknown_ide", detail: `Could not determine a supported IDE for session "${body.sessionId}".` },
          false,
        )
        return true
      }
      const outcome = resumeSessionInIde(
        {
          sessionId: body.sessionId,
          ideId,
          ...(latestWithMeta?.repo ? { repoDir: latestWithMeta.repo } : {}),
          ...(body.prompt ? { prompt: body.prompt } : {}),
        },
        deps.launcherOptions,
      )
      sendJson(res, outcome.ok ? 200 : outcome.status, outcome, false)
    } catch (err) {
      sendStoreUnavailable(res, err, false)
    }
    return true
  }

  if (pathname !== "/api/launch") return false

  if (method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed", allow: ["POST"] }, method === "HEAD", { Allow: "POST" })
    return true
  }

  const guard = validateLaunchRequest(req, deps.getBoundPort(), deps.csrfToken)
  if (!guard.ok) {
    sendJson(res, guard.status, { error: guard.error, detail: guard.detail }, false)
    return true
  }

  const body = await readLaunchJsonBody(req)
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error, detail: body.detail }, false)
    return true
  }

  if (!isLaunchIdeId(body.ide)) {
    sendJson(res, 400, { error: "unknown_ide", detail: `Unsupported IDE "${body.ide}".` }, false)
    return true
  }
  if (body.effort !== undefined && !isLaunchEffort(body.effort)) {
    sendJson(res, 400, { error: "invalid_effort", detail: `Unsupported effort "${body.effort}".` }, false)
    return true
  }
  if (body.mode !== undefined && !isLaunchMode(body.mode)) {
    sendJson(res, 400, { error: "invalid_mode", detail: `Unsupported mode "${body.mode}".` }, false)
    return true
  }

  try {
    const resolvedTasks: Task[] = []
    const seenTaskIds = new Set<string>()
    for (const rawId of body.taskIds) {
      const found = await deps.getTaskForLaunch(rawId)
      if (!found) {
        sendJson(res, 404, { error: "task_not_found", detail: `No task found for "${rawId}".` }, false)
        return true
      }
      if (!seenTaskIds.has(found.id)) {
        seenTaskIds.add(found.id)
        resolvedTasks.push(found)
      }
    }

    let allTasksById: ReadonlyMap<string, Task> | undefined
    if (resolvedTasks.some((task) => task.blockedBy.length > 0) && deps.getAllTasksForLaunch) {
      const allTasks = await deps.getAllTasksForLaunch()
      allTasksById = new Map(allTasks.map((task) => [task.id, task]))
    }

    const outcome = launchTasksInIde(
      resolvedTasks,
      body.ide,
      {
        ...(body.model ? { model: body.model } : {}),
        ...(body.effort ? { effort: body.effort } : {}),
        ...(body.mode ? { mode: body.mode } : {}),
        ...(body.extraInstructions ? { extraInstructions: body.extraInstructions } : {}),
        ...(body.promptOverride ? { promptOverride: body.promptOverride } : {}),
      },
      {
        ...deps.launcherOptions,
        ...(deps.now ? { now: deps.now } : {}),
        ...(allTasksById ? { allTasksById } : {}),
      },
    )
    sendJson(res, outcome.ok ? 200 : outcome.status, outcome, false)
  } catch (err) {
    if (err instanceof ShortTaskIdError) {
      const ambiguous = /names \d+ tasks/.test(err.message)
      sendJson(
        res,
        ambiguous ? 409 : 404,
        { error: ambiguous ? "ambiguous_task_id" : "task_not_found", detail: err.message },
        false,
      )
      return true
    }
    sendStoreUnavailable(res, err, false)
  }
  return true
}
