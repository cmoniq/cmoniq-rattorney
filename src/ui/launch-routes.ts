import type { IncomingMessage, ServerResponse } from "node:http"
import type { MessageRecord } from "../core/model.js"
import { deriveTaskClass } from "../core/quotapus-observations.js"
import { ShortTaskIdError } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import { sendJson, sendStoreUnavailable } from "./http-helpers.js"
import { launchTasksInIde, type IdeLauncherOptions } from "./ide-launcher.js"
import { isLaunchEffort, isLaunchIdeId, isLaunchMode } from "./launch-args.js"
import { readLaunchJsonBody, validateLaunchRequest } from "./launch-guard.js"
import type { LaunchFitQuery, LaunchFitSize, LaunchOptionsResponse, LaunchQuotapusSummary } from "./launch-quotapus.js"
import { normalizeSessionIdeId, readResumeSessionBody, resumeSessionInIde } from "./launch-session.js"

const FIT_SIZES: ReadonlySet<string> = new Set(["S", "M", "L", "XL"])
const FIT_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const FIT_PROVIDER_RE = /^[a-z][a-z0-9_-]{0,63}$/
const MAX_FIT_TASK_IDS = 10

export interface LaunchRouteDeps {
  readonly getBoundPort: () => number
  readonly csrfToken: string
  readonly launcherOptions: IdeLauncherOptions
  readonly getTaskForLaunch: (taskId: string) => Promise<Task | undefined>
  readonly getAllTasksForLaunch?: () => Promise<readonly Task[]>
  readonly getSessionMessages?: (sessionId: string) => Promise<readonly MessageRecord[]>
  readonly now?: () => number
  readonly inspectLaunchOptions: (forceRefresh: boolean, fitQuery?: LaunchFitQuery) => Promise<LaunchOptionsResponse>
  readonly inspectQuotapus?: (forceRefresh: boolean) => Promise<LaunchQuotapusSummary>
}

async function parseLaunchFitQuery(
  params: URLSearchParams,
  getTaskForLaunch: (taskId: string) => Promise<Task | undefined>,
): Promise<{ readonly ok: true; readonly query?: LaunchFitQuery } | { readonly ok: false; readonly detail: string }> {
  const rawTaskIds: string[] = []
  const singleTaskId = params.get("taskId")?.trim()
  if (singleTaskId) rawTaskIds.push(singleTaskId)
  const multiTaskIds = params.get("taskIds")?.trim()
  if (multiTaskIds) {
    for (const part of multiTaskIds.split(",")) {
      const trimmed = part.trim()
      if (trimmed) rawTaskIds.push(trimmed)
    }
  }

  let derivedTaskClass: string | undefined
  let derivedProject: string | undefined
  let derivedRoomEstimate: number | undefined
  if (rawTaskIds.length > 0) {
    const resolved: Task[] = []
    for (const id of rawTaskIds.slice(0, MAX_FIT_TASK_IDS)) {
      try {
        const task = await getTaskForLaunch(id)
        if (task) resolved.push(task)
      } catch {
        // Ignore stale or ambiguous task references so Launch Composer still loads cleanly.
      }
    }
    if (resolved.length > 0) {
      derivedTaskClass = deriveTaskClass(resolved[0]!)
      const firstProject = resolved[0]!.project?.trim()
      if (firstProject && FIT_IDENTIFIER_RE.test(firstProject)) derivedProject = firstProject
      if (resolved.every((t) => typeof t.batch?.roomEstimate === "number" && t.batch.roomEstimate > 0)) {
        const sum = resolved.reduce((acc, t) => acc + (t.batch?.roomEstimate ?? 0), 0)
        if (Number.isFinite(sum) && sum > 0) derivedRoomEstimate = Math.min(1, sum)
      }
    }
  }

  let size: LaunchFitSize | undefined
  const rawSize = params.get("size")?.trim()
  if (rawSize !== undefined && rawSize.length > 0) {
    const upper = rawSize.toUpperCase()
    if (!FIT_SIZES.has(upper)) {
      return { ok: false, detail: `size must be one of S, M, L, XL (got "${rawSize}").` }
    }
    size = upper as LaunchFitSize
  }

  let estimatedTokens: number | undefined
  const rawTokens = params.get("estimatedTokens")?.trim()
  if (rawTokens !== undefined && rawTokens.length > 0) {
    const num = Number(rawTokens)
    if (!Number.isFinite(num) || num <= 0) {
      return { ok: false, detail: `estimatedTokens must be a positive number (got "${rawTokens}").` }
    }
    estimatedTokens = num
  }

  let roomEstimate: number | undefined
  const rawRoom = params.get("roomEstimate")?.trim()
  if (rawRoom !== undefined && rawRoom.length > 0) {
    const num = Number(rawRoom)
    if (!Number.isFinite(num) || num <= 0 || num > 1) {
      return { ok: false, detail: `roomEstimate must be a number in (0, 1] (got "${rawRoom}").` }
    }
    roomEstimate = num
  }

  let taskClass: string | undefined
  const rawTaskClass = params.get("taskClass")?.trim()
  if (rawTaskClass !== undefined && rawTaskClass.length > 0) {
    if (!FIT_IDENTIFIER_RE.test(rawTaskClass)) {
      return { ok: false, detail: `taskClass must be a valid identifier (got "${rawTaskClass}").` }
    }
    taskClass = rawTaskClass.toLowerCase()
  }

  let project: string | undefined
  const rawProject = params.get("project")?.trim()
  if (rawProject !== undefined && rawProject.length > 0) {
    if (!FIT_IDENTIFIER_RE.test(rawProject)) {
      return { ok: false, detail: `project must be a valid identifier (got "${rawProject}").` }
    }
    project = rawProject
  }

  let provider: string | undefined
  const rawProvider = params.get("provider")?.trim()
  if (rawProvider !== undefined && rawProvider.length > 0) {
    if (!FIT_PROVIDER_RE.test(rawProvider)) {
      return { ok: false, detail: `provider must be a valid lowercase subscription id (got "${rawProvider}").` }
    }
    provider = rawProvider
  }

  const finalTaskClass = taskClass ?? derivedTaskClass
  const finalProject = project ?? derivedProject
  const finalRoomEstimate =
    roomEstimate ?? (size === undefined && estimatedTokens === undefined ? derivedRoomEstimate : undefined)

  if (
    finalTaskClass === undefined &&
    size === undefined &&
    estimatedTokens === undefined &&
    finalRoomEstimate === undefined
  ) {
    return { ok: true }
  }
  return {
    ok: true,
    query: {
      ...(provider ? { provider } : {}),
      ...(finalTaskClass ? { taskClass: finalTaskClass } : {}),
      ...(finalProject ? { project: finalProject } : {}),
      ...(size ? { size } : {}),
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      ...(finalRoomEstimate !== undefined ? { roomEstimate: finalRoomEstimate } : {}),
    },
  }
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
    const parsedFit = await parseLaunchFitQuery(parsedUrl.searchParams, deps.getTaskForLaunch)
    if (!parsedFit.ok) {
      sendJson(res, 400, { error: "invalid_query", detail: parsedFit.detail }, headOnly)
      return true
    }
    const payload = await deps.inspectLaunchOptions(forceRefresh, parsedFit.query)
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
