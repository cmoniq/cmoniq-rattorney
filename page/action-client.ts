import type { BackendTopologyStatus } from "./render-backend.js"
import type { TaskDetailResponse, VerificationStatus } from "./types.js"

const GATEWAY_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504])

function readCsrfToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="rattorney-csrf"]')
  return meta?.content.trim() ?? ""
}

export function buildActionHeaders(csrfToken: string, hasJsonBody = true): Record<string, string> {
  return {
    Accept: "application/json",
    ...(hasJsonBody ? { "Content-Type": "application/json" } : {}),
    "X-CSRF-Token": csrfToken,
  }
}

export type ParsedActionJson<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export async function readActionJson<T>(res: Response): Promise<ParsedActionJson<T>> {
  const raw = await res.text()
  if (!raw.trim()) {
    return {
      ok: false,
      status: res.status,
      error: res.ok ? "invalid_response" : "http_error",
      detail: `Server returned an empty response (HTTP ${res.status}) — rattorney UI may be restarting; wait a moment and try again.`,
    }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        status: res.status,
        error: "invalid_response",
        detail: `Server returned an unexpected response (HTTP ${res.status}) — reload the page and try again.`,
      }
    }
    return { ok: true, data: parsed as T }
  } catch {
    const hint = GATEWAY_UNAVAILABLE_STATUSES.has(res.status)
      ? "rattorney UI is temporarily unavailable or restarting — wait a moment and try again."
      : "Server returned a non-JSON response — reload the page and try again."
    return {
      ok: false,
      status: res.status,
      error: res.ok ? "invalid_response" : "http_error",
      detail: `HTTP ${res.status}: ${hint}`,
    }
  }
}

export type CloseLiveRequestResult =
  | { readonly ok: true; readonly requestId: string; readonly kind: "accepted" | "superseded" }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export type DismissStaleRequestsResult =
  | { readonly ok: true; readonly kind: "superseded"; readonly closed: readonly string[]; readonly missing: readonly string[]; readonly count: number }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export type VerificationMutationResult =
  | { readonly ok: true; readonly detail: TaskDetailResponse }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export type ConflictKeepChoice = "remote" | "local" | "board" | "client"

export type ConflictResolveResult =
  | { readonly ok: true; readonly id: string; readonly keep: ConflictKeepChoice; readonly message: string; readonly backend: BackendTopologyStatus }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export type SessionReplyResult =
  | { readonly ok: true; readonly ide: string; readonly label: string; readonly terminal: string }
  | { readonly ok: false; readonly detail: string }

export type LiveSessionFocusResult =
  | { readonly ok: true; readonly method: "window" | "terminal-attach"; readonly detail: string; readonly sharedTerminalWindow?: boolean }
  | { readonly ok: false; readonly status: number; readonly detail: string }

export type LiveSessionMessageResult =
  | { readonly ok: true; readonly method: "opencode-run" | "codex-queue"; readonly detail: string }
  | { readonly ok: false; readonly status: number; readonly detail: string }

/** Conclude an open live request via CSRF-guarded `POST /api/requests/:id/close`. */
export async function closeLiveRequest(
  requestId: string,
  payload: { readonly kind: "accepted" | "superseded"; readonly reason?: string },
): Promise<CloseLiveRequestResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, status: 403, error: "missing_csrf", detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch(`/api/requests/${encodeURIComponent(requestId)}/close`, {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify(payload),
    })
    const parsed = await readActionJson<{ ok?: boolean; requestId?: string; kind?: "accepted" | "superseded"; error?: string; detail?: string }>(res)
    if (!parsed.ok) return parsed
    const data = parsed.data
    if (!res.ok || !data.ok) {
      return { ok: false, status: res.status, error: data.error ?? "request_failed", detail: data.detail ?? `HTTP ${res.status}` }
    }
    return { ok: true, requestId: data.requestId ?? requestId, kind: data.kind ?? payload.kind }
  } catch (err) {
    return { ok: false, status: 0, error: "network_error", detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Bulk-dismiss stale/not-running open live requests as `superseded` via CSRF-guarded `POST /api/requests/dismiss-stale`. */
export async function dismissStaleLiveRequests(
  requestIds: readonly string[],
  reason?: string,
): Promise<DismissStaleRequestsResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, status: 403, error: "missing_csrf", detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch("/api/requests/dismiss-stale", {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify({ requestIds, ...(reason ? { reason } : {}) }),
    })
    const parsed = await readActionJson<{
      ok?: boolean
      closed?: readonly string[]
      missing?: readonly string[]
      count?: number
      error?: string
      detail?: string
    }>(res)
    if (!parsed.ok) return parsed
    const data = parsed.data
    if (!res.ok || !data.ok) {
      return { ok: false, status: res.status, error: data.error ?? "request_failed", detail: data.detail ?? `HTTP ${res.status}` }
    }
    const closed = data.closed ?? []
    return { ok: true, kind: "superseded", closed, missing: data.missing ?? [], count: data.count ?? closed.length }
  } catch (err) {
    return { ok: false, status: 0, error: "network_error", detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Update a single verification checklist item via CSRF-guarded `POST /api/tasks/:id/verification`. */
export async function updateTaskVerification(
  taskId: string,
  payload: { readonly index: number; readonly status: VerificationStatus; readonly comment?: string },
): Promise<VerificationMutationResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, status: 403, error: "missing_csrf", detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/verification`, {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify(payload),
    })
    const parsed = await readActionJson<TaskDetailResponse & { ok?: boolean; error?: string; detail?: string }>(res)
    if (!parsed.ok) return parsed
    const data = parsed.data
    if (!res.ok || !data.task) {
      return { ok: false, status: res.status, error: data.error ?? "request_failed", detail: data.detail ?? `HTTP ${res.status}` }
    }
    return { ok: true, detail: data }
  } catch (err) {
    return { ok: false, status: 0, error: "network_error", detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Resolve a parked offline sync conflict via CSRF-guarded `POST /api/backend/conflicts/resolve`. */
export async function resolveParkedConflict(
  conflictId: string,
  keep: ConflictKeepChoice,
): Promise<ConflictResolveResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, status: 403, error: "missing_csrf", detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch("/api/backend/conflicts/resolve", {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify({ id: conflictId, keep }),
    })
    const parsed = await readActionJson<{
      ok?: boolean
      id?: string
      keep?: ConflictKeepChoice
      message?: string
      backend?: BackendTopologyStatus
      error?: string
      detail?: string
    }>(res)
    if (!parsed.ok) return parsed
    const data = parsed.data
    if (!res.ok || !data.ok || !data.backend) {
      return { ok: false, status: res.status, error: data.error ?? "request_failed", detail: data.detail ?? `HTTP ${res.status}` }
    }
    return { ok: true, id: data.id ?? conflictId, keep: data.keep ?? keep, message: data.message ?? "Resolved conflict", backend: data.backend }
  } catch (err) {
    return { ok: false, status: 0, error: "network_error", detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Resume a session in its IDE with an optional inline reply prompt via `POST /api/launch/session`. */
export async function replyToLiveSession(
  sessionId: string,
  ide: string | undefined,
  prompt?: string,
): Promise<SessionReplyResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, detail: "Missing launch CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch("/api/launch/session", {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify({
        sessionId,
        ...(ide ? { ide } : {}),
        ...(prompt?.trim() ? { prompt: prompt.trim() } : {}),
      }),
    })
    const parsed = await readActionJson<{
      ok?: boolean
      ide?: string
      label?: string
      terminal?: string
      detail?: string
      recovery?: string
    }>(res)
    if (!parsed.ok) return { ok: false, detail: parsed.detail }
    const payload = parsed.data
    if (!res.ok || !payload.ok) {
      return { ok: false, detail: [payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — ") }
    }
    return { ok: true, ide: payload.ide ?? ide ?? "IDE", label: payload.label ?? ide ?? "IDE", terminal: payload.terminal ?? "terminal" }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Focus an already-open local window or attach a live session via CSRF-guarded `POST /api/sessions/:id/focus`. */
export async function focusLiveSession(sessionId: string, ide?: string): Promise<LiveSessionFocusResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, status: 403, detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/focus`, {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify(ide ? { ide } : {}),
    })
    const parsed = await readActionJson<{
      ok?: boolean
      method?: "window" | "terminal-attach"
      detail?: string
      recovery?: string
      sharedTerminalWindow?: boolean
    }>(res)
    if (!parsed.ok) return { ok: false, status: parsed.status, detail: parsed.detail }
    const payload = parsed.data
    if (!res.ok || !payload.ok) {
      return {
        ok: false,
        status: res.status,
        detail: [payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "),
      }
    }
    return {
      ok: true,
      method: payload.method ?? "window",
      detail: payload.detail ?? "Focused live session",
      ...(payload.sharedTerminalWindow ? { sharedTerminalWindow: true } : {}),
    }
  } catch (err) {
    return { ok: false, status: 0, detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Send a live message into an existing OpenCode or Codex session via CSRF-guarded `POST /api/sessions/:id/message`. */
export async function sendLiveSessionMessage(
  sessionId: string,
  message: string,
  ide?: string,
): Promise<LiveSessionMessageResult> {
  const csrfToken = readCsrfToken()
  if (!csrfToken) {
    return { ok: false, status: 403, detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/message`, {
      method: "POST",
      headers: buildActionHeaders(csrfToken),
      body: JSON.stringify({ message, ...(ide ? { ide } : {}) }),
    })
    const parsed = await readActionJson<{
      ok?: boolean
      method?: "opencode-run" | "codex-queue"
      detail?: string
      recovery?: string
    }>(res)
    if (!parsed.ok) return { ok: false, status: parsed.status, detail: parsed.detail }
    const payload = parsed.data
    if (!res.ok || !payload.ok) {
      return {
        ok: false,
        status: res.status,
        detail: [payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "),
      }
    }
    return {
      ok: true,
      method: payload.method ?? "opencode-run",
      detail: payload.detail ?? "Sent message to live session",
    }
  } catch (err) {
    return { ok: false, status: 0, detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Invoke CSRF-protected `POST /api/launch/session` to attach/resume a session in a terminal IDE. */
export async function resumeSessionInIdeClient(
  sessionId: string,
  ide: string | undefined,
  showToast: (message: string, tone?: "good" | "bad" | "accent") => void,
): Promise<void> {
  const res = await replyToLiveSession(sessionId, ide)
  if (!res.ok) {
    showToast(`Could not resume session: ${res.detail}`, "bad")
    return
  }
  showToast(`Resumed ${sessionId.slice(0, 14)} in ${res.label} (${res.terminal})`, "good")
}
