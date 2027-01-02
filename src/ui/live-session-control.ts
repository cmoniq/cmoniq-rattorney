import type { IncomingMessage, ServerResponse } from "node:http"
import {
  focusLocalLiveSession,
  inspectLocalLiveSessions,
  isSafeLiveSessionId,
  sendLocalLiveMessage,
  validateLiveMessageText,
  type AgenticIde,
  type LocalLiveSessionsDeps,
  type LocalLiveSessionsSnapshot,
} from "@cmoniq/cmoniq-ide-adapter"
import type { MessageRecord } from "../core/model.js"
import { evaluateOpenRequestTriageMap, type RequestStaleSignal } from "../core/request-triage.js"
import type { RequestTriageWorktreeInfo } from "../core/request-triage-probes.js"
import type { Task } from "../core/work-model.js"
import { UI_REFUSED, UI_SESSION_FOCUSED, UI_SESSION_MESSAGED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { parseInnerSegment, readStrictJsonObject } from "./action-body.js"
import { sendJson, sendStoreUnavailable } from "./http-helpers.js"
import type { IdeLauncherOptions } from "./ide-launcher.js"
import { readUiLaunchConfig } from "./launch-cwd.js"
import { validateLaunchRequest } from "./launch-guard.js"
import { normalizeSessionIdeId } from "./launch-session.js"
import {
  emptyLocalLiveSnapshot,
  extractLocalSessionHints,
  mapLiveControlFailureStatus,
  spawnTerminalAttach,
  toControlSummary,
  type LocalSessionControlSummary,
} from "./live-session-helpers.js"
import { createScopedTriageTaskLoader } from "./live-session-triage-tasks.js"
import { createAsyncWorktreeInspector } from "./live-session-worktree.js"
import { hasDeadSessionStaleSignal, toLiveRequestTriageSummary, type LiveRequestsResponse } from "./requests-types.js"
import type { SessionTimelineResponse } from "./session-model.js"

export { extractLocalSessionHints, type LocalSessionControlSummary }

const LOCAL_LIVE_TTL_MS = 3_000
const FOCUS_ALLOWED_KEYS = new Set(["ide"])
const MESSAGE_ALLOWED_KEYS = new Set(["ide", "message"])

export interface LiveSessionControlDeps {
  readonly getBoundPort: () => number
  readonly csrfToken: string
  readonly launcherOptions: IdeLauncherOptions
  readonly listOpenMessages: () => Promise<readonly MessageRecord[]>
  readonly getSessionMessages: (sessionId: string) => Promise<readonly MessageRecord[]>
  readonly getTasksSnapshot?: () => Promise<readonly Task[]>
  readonly now: () => number
  readonly liveDeps?: LocalLiveSessionsDeps
  readonly inspectWorktree?: (
    record: MessageRecord,
    nowMs: number,
  ) => RequestTriageWorktreeInfo | Promise<RequestTriageWorktreeInfo>
}

export interface LiveSessionControlController {
  inspect(messages: readonly MessageRecord[], forceRefresh?: boolean): Promise<LocalLiveSessionsSnapshot>
  enrichLiveRequests(payload: LiveRequestsResponse, messages: readonly MessageRecord[]): Promise<LiveRequestsResponse>
  enrichSessionTimeline(payload: SessionTimelineResponse, messages: readonly MessageRecord[]): Promise<SessionTimelineResponse>
  handleRoute(req: IncomingMessage, res: ServerResponse, pathname: string, parsedUrl: URL): Promise<boolean>
}

function logControlRefusal(method: string, pathname: string, status: number, code: string, detail: string): void {
  getLogger().warn(`UI live session control refused (${status} ${code}): ${detail}`, {
    event: UI_REFUSED,
    ui_method: method,
    ui_path: pathname,
    ui_status: status,
    ui_error: code,
  })
}

/** Create the `SRQ-RAT-216` local live session controller backed by `@cmoniq/cmoniq-ide-adapter`. */
export function createLiveSessionControl(deps: LiveSessionControlDeps): LiveSessionControlController {
  let cached: { snapshot: LocalLiveSessionsSnapshot; atMs: number; hintKey: string } | undefined
  const nextTriageTaskLoader = createScopedTriageTaskLoader(deps.getTasksSnapshot)
  const inspectWorktree = deps.inspectWorktree ?? createAsyncWorktreeInspector({ now: deps.now })

  const resolveDeps = (): LocalLiveSessionsDeps => ({
    ...(deps.launcherOptions.env ? { env: deps.launcherOptions.env } : {}),
    ...(deps.launcherOptions.platform ? { platform: deps.launcherOptions.platform } : {}),
    now: deps.now,
    ...deps.liveDeps,
  })

  const inspect = async (
    messages: readonly MessageRecord[],
    forceRefresh = false,
  ): Promise<LocalLiveSessionsSnapshot> => {
    const hints = extractLocalSessionHints(messages)
    const hintKey = hints.map((h) => `${h.sessionId}:${h.ide}:${h.idePid ?? ""}`).sort().join("|")
    if (!forceRefresh && cached && cached.hintKey === hintKey && deps.now() - cached.atMs < LOCAL_LIVE_TTL_MS) {
      return cached.snapshot
    }
    try {
      const snapshot = await inspectLocalLiveSessions({ hints, deps: resolveDeps() })
      cached = { snapshot, atMs: deps.now(), hintKey }
      return snapshot
    } catch {
      return emptyLocalLiveSnapshot(deps.now())
    }
  }

  const enrichLiveRequests = async (
    payload: LiveRequestsResponse,
    messages: readonly MessageRecord[],
  ): Promise<LiveRequestsResponse> => {
    const snapshot = await inspect(messages, false)
    const sessionHistories = new Map<string, readonly MessageRecord[]>()
    for (const ses of payload.sessions) {
      try {
        sessionHistories.set(ses.session, await deps.getSessionMessages(ses.session))
      } catch {
        sessionHistories.set(ses.session, messages.filter((m) => m.session === ses.session))
      }
    }
    const taskLoader = nextTriageTaskLoader()
    const triageMap = await evaluateOpenRequestTriageMap({
      openRecords: messages,
      sessionHistories,
      deps: {
        now: deps.now,
        env: deps.launcherOptions.env,
        inspectLiveSessions: async () => snapshot,
        inspectWorktree,
        loadTasksById: (taskIds) => taskLoader.loadTasksById(taskIds),
        loadTaskClosure: (targetTasks) => taskLoader.loadTaskClosure(targetTasks),
      },
    })
    const controlParts: string[] = []
    const sessions = payload.sessions.map((ses) => {
      const localControl = toControlSummary(snapshot.bySessionId[ses.session])
      const sesSignals = new Set<RequestStaleSignal>()
      const enrichedReqs = ses.requests.map((req) => {
        const info = triageMap.get(req.id)
        const signals = info?.staleSignals
        const triage = toLiveRequestTriageSummary(info)
        if (signals) for (const sig of signals) sesSignals.add(sig)
        return {
          ...req,
          ...(localControl ? { localControl } : {}),
          ...(signals && signals.length > 0 ? { staleSignals: signals } : {}),
          ...(triage ? { triage } : {}),
        }
      })
      const staleList = [...sesSignals]
      const leadTriage = enrichedReqs[0]?.triage
      if (localControl || staleList.length > 0 || leadTriage) {
        controlParts.push(
          `${ses.session}:${localControl?.running ? 1 : 0}:${localControl?.focusKind ?? ""}:${localControl?.messageKind ?? ""}:${localControl?.status ?? ""}:${leadTriage?.processState ?? ""}:${leadTriage?.worktree.state ?? ""}:${leadTriage?.linkedTask?.status ?? ""}:${staleList.join("+")}`,
        )
      }
      return {
        ...ses,
        ...(localControl ? { localControl } : {}),
        ...(staleList.length > 0 ? { staleSignals: staleList } : {}),
        requests: enrichedReqs,
      }
    })
    const requests = payload.requests.map((req) => {
      const localControl = toControlSummary(snapshot.bySessionId[req.session])
      const info = triageMap.get(req.id)
      const signals = info?.staleSignals
      const triage = toLiveRequestTriageSummary(info)
      return {
        ...req,
        ...(localControl ? { localControl } : {}),
        ...(signals && signals.length > 0 ? { staleSignals: signals } : {}),
        ...(triage ? { triage } : {}),
      }
    })
    const staleNeedsAttention = requests.filter((r) => r.needsAttention && hasDeadSessionStaleSignal(r.staleSignals)).length
    const digest = controlParts.length > 0 ? `${payload.digest}|local:${controlParts.sort().join(",")}` : payload.digest
    return { ...payload, digest, counts: { ...payload.counts, staleNeedsAttention }, sessions, requests }
  }

  const enrichSessionTimeline = async (
    payload: SessionTimelineResponse,
    messages: readonly MessageRecord[],
  ): Promise<SessionTimelineResponse> => {
    const snapshot = await inspect(messages, false)
    const localControl = toControlSummary(snapshot.bySessionId[payload.session])
    return localControl ? { ...payload, localControl } : payload
  }

  const handleRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    parsedUrl: URL,
  ): Promise<boolean> => {
    const method = (req.method ?? "GET").toUpperCase()

    if (pathname === "/api/live/local") {
      const headOnly = method === "HEAD"
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed", allow: ["GET", "HEAD"] }, false, { Allow: "GET, HEAD" })
        return true
      }
      try {
        const messages = await deps.listOpenMessages()
        const snapshot = await inspect(messages, parsedUrl.searchParams.get("refresh") === "1")
        const sessions = snapshot.sessions.map((s) => ({ ide: s.ide, sessionId: s.sessionId, ...toControlSummary(s) }))
        sendJson(
          res,
          200,
          { readOnly: true, inspectedAt: snapshot.inspectedAt, wmctrlAvailable: snapshot.wmctrlAvailable, availability: snapshot.availability, sessions },
          headOnly,
          {},
          req.headers["accept-encoding"],
        )
      } catch (err) {
        sendStoreUnavailable(res, err, headOnly)
      }
      return true
    }

    const focusSeg = parseInnerSegment(pathname, "/api/sessions/", "/focus")
    const messageSeg = parseInnerSegment(pathname, "/api/sessions/", "/message")
    if (focusSeg === undefined && messageSeg === undefined) return false

    const isMessage = messageSeg !== undefined
    let sessionId: string
    try {
      sessionId = decodeURIComponent((isMessage ? messageSeg : focusSeg)!).trim()
    } catch {
      const detail = "Session identifier is not valid URI encoding."
      logControlRefusal(method, pathname, 400, "invalid_session_id", detail)
      sendJson(res, 400, { ok: false, error: "invalid_session_id", detail }, false)
      return true
    }

    if (method !== "POST") {
      const detail = `Method ${method} is not allowed on ${pathname}.`
      logControlRefusal(method, pathname, 405, "method_not_allowed", detail)
      sendJson(res, 405, { error: "method_not_allowed", allow: ["POST"], detail }, method === "HEAD", { Allow: "POST" })
      return true
    }

    const guard = validateLaunchRequest(req, deps.getBoundPort(), deps.csrfToken)
    if (!guard.ok) {
      logControlRefusal("POST", pathname, guard.status, guard.error, guard.detail)
      sendJson(res, guard.status, { ok: false, error: guard.error, detail: guard.detail }, false)
      return true
    }
    const env = deps.launcherOptions.env ?? process.env
    const config = deps.launcherOptions.config ?? readUiLaunchConfig(env)
    if (config.enabled === false) {
      const detail = "IDE session control is disabled in rattorney configuration (ui.launch.enabled=false)."
      logControlRefusal("POST", pathname, 403, "launcher_disabled", detail)
      sendJson(res, 403, { ok: false, error: "launcher_disabled", detail }, false)
      return true
    }
    if (!isSafeLiveSessionId(sessionId)) {
      const detail = `Refused unsafe session identifier "${sessionId}".`
      logControlRefusal("POST", pathname, 400, "invalid_session_id", detail)
      sendJson(res, 400, { ok: false, error: "invalid_session_id", detail }, false)
      return true
    }

    const parsedBody = await readStrictJsonObject(req, isMessage ? MESSAGE_ALLOWED_KEYS : FOCUS_ALLOWED_KEYS, !isMessage)
    if (!parsedBody.ok) {
      logControlRefusal("POST", pathname, parsedBody.status, parsedBody.error, parsedBody.detail)
      sendJson(res, parsedBody.status, { ok: false, error: parsedBody.error, detail: parsedBody.detail }, false)
      return true
    }
    const rawIde = parsedBody.record.ide
    if (rawIde !== undefined && (typeof rawIde !== "string" || !normalizeSessionIdeId(rawIde))) {
      const detail = "Field `ide` must be a supported IDE identifier (opencode, claude-code, antigravity, or codex)."
      logControlRefusal("POST", pathname, 400, "unknown_ide", detail)
      sendJson(res, 400, { ok: false, error: "unknown_ide", detail }, false)
      return true
    }
    if (isMessage) {
      const msgCheck = validateLiveMessageText(parsedBody.record.message as string)
      if (!msgCheck.ok) {
        logControlRefusal("POST", pathname, 400, "invalid_message", msgCheck.detail)
        sendJson(res, 400, { ok: false, error: "invalid_message", detail: msgCheck.detail }, false)
        return true
      }
    }

    try {
      const messages = await deps.getSessionMessages(sessionId)
      if (messages.length === 0) {
        const detail = `No session found for "${sessionId}".`
        logControlRefusal("POST", pathname, 404, "session_not_found", detail)
        sendJson(res, 404, { ok: false, error: "session_not_found", detail }, false)
        return true
      }
      const hint = extractLocalSessionHints(messages).find((h) => h.sessionId === sessionId)
      const latest = [...messages].reverse().find((m) => m.ide || m.repo) ?? messages[messages.length - 1]
      const ide: AgenticIde | undefined =
        (typeof rawIde === "string" ? normalizeSessionIdeId(rawIde) : undefined) ??
        hint?.ide ??
        normalizeSessionIdeId(latest?.ide)
      if (!ide) {
        const detail = `Could not determine a supported IDE for session "${sessionId}".`
        logControlRefusal("POST", pathname, 400, "unknown_ide", detail)
        sendJson(res, 400, { ok: false, error: "unknown_ide", detail }, false)
        return true
      }
      const cwd = hint?.cwd ?? latest?.repo

      if (!isMessage) {
        const focusRes = await focusLocalLiveSession(
          {
            sessionId,
            ide,
            ...(hint?.idePid !== undefined ? { idePid: hint.idePid } : {}),
            ...(hint?.title ? { title: hint.title } : {}),
            ...(cwd ? { cwd } : {}),
          },
          resolveDeps(),
        )
        if (!focusRes.ok) {
          const status = mapLiveControlFailureStatus(focusRes.code)
          logControlRefusal("POST", pathname, status, focusRes.code, focusRes.detail)
          sendJson(res, status, { ok: false, error: focusRes.code, detail: focusRes.detail, recovery: focusRes.recovery }, false)
          return true
        }
        if (focusRes.method === "terminal-attach") {
          const launched = spawnTerminalAttach(deps.launcherOptions, focusRes)
          if (!launched.ok) {
            logControlRefusal("POST", pathname, launched.status, launched.error, launched.detail)
            sendJson(res, launched.status, { ok: false, error: launched.error, detail: launched.detail }, false)
            return true
          }
          getLogger().info(`UI attached live ${ide} session ${sessionId} (${launched.terminal})`, {
            event: UI_SESSION_FOCUSED,
            session_id: sessionId,
            ide,
            method: launched.method,
          })
          sendJson(res, 200, launched, false)
          return true
        }
        getLogger().info(`UI focused live ${ide} window for session ${sessionId}`, {
          event: UI_SESSION_FOCUSED,
          session_id: sessionId,
          ide,
          method: "window",
        })
        sendJson(
          res,
          200,
          {
            ok: true,
            method: "window",
            ide: focusRes.ide,
            sessionId: focusRes.sessionId,
            ...(focusRes.windowTitle ? { windowTitle: focusRes.windowTitle } : {}),
            ...(focusRes.sharedTerminalWindow ? { sharedTerminalWindow: true } : {}),
            detail: focusRes.detail,
          },
          false,
        )
        return true
      }

      const sendRes = await sendLocalLiveMessage(
        {
          sessionId,
          ide,
          message: parsedBody.record.message as string,
          ...(cwd ? { cwd } : {}),
          ...(hint?.idePid !== undefined ? { idePid: hint.idePid } : {}),
          ...(hint?.title ? { title: hint.title } : {}),
        },
        resolveDeps(),
      )
      if (!sendRes.ok) {
        const status = mapLiveControlFailureStatus(sendRes.code)
        logControlRefusal("POST", pathname, status, sendRes.code, sendRes.detail)
        sendJson(res, status, { ok: false, error: sendRes.code, detail: sendRes.detail, recovery: sendRes.recovery }, false)
        return true
      }
      getLogger().info(`UI sent live message to ${ide} session ${sessionId} via ${sendRes.method}`, {
        event: UI_SESSION_MESSAGED,
        session_id: sessionId,
        ide,
        method: sendRes.method,
      })
      sendJson(res, 200, sendRes, false)
      return true
    } catch (err) {
      sendStoreUnavailable(res, err, false)
      return true
    }
  }

  return { inspect, enrichLiveRequests, enrichSessionTimeline, handleRoute }
}
