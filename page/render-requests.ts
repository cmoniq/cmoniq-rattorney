import { makeSessionBadge } from "./cockpit-urls.js"
import { el, formatRelativeTime, makeEmptyIcon, makeMetaChip } from "./element.js"
import {
  renderLiveRequestTicket,
  type LiveRequestFilterMode,
  type LiveRequestItem,
  type LiveRequestPhase,
  type LiveRequestsCounts,
  type LiveRequestsResponse,
  type LiveSessionGroup,
  type LiveStreamStatus,
} from "./render-request-ticket.js"
import type { SiblingCockpits } from "./types.js"

export type {
  LiveRequestFilterMode,
  LiveRequestItem,
  LiveRequestPhase,
  LiveRequestsCounts,
  LiveRequestsResponse,
  LiveSessionGroup,
  LiveStreamStatus,
}

interface PipelineStageSpec {
  readonly phase: LiveRequestPhase
  readonly label: string
  readonly hint: string
  readonly tone: string
}

const PIPELINE_STAGES: readonly PipelineStageSpec[] = [
  { phase: "reading", label: "Reading", hint: "Parsing request", tone: "open" },
  { phase: "working", label: "Working", hint: "Executing changes", tone: "warn" },
  { phase: "question", label: "Question", hint: "Awaiting Simon", tone: "bad" },
  { phase: "blocked", label: "Blocked", hint: "Gate / ambiguity", tone: "bad" },
  { phase: "unvalidated", label: "Unvalidated", hint: "Needs verification", tone: "bad" },
  { phase: "judgement-needed", label: "Judgement", hint: "Needs decision", tone: "warn" },
  { phase: "validated", label: "Validated", hint: "Verified ready", tone: "good" },
]

function matchesRequestQuery(req: LiveRequestItem, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [
    req.id,
    req.session,
    req.title,
    req.phase,
    req.ide ?? "",
    req.branch ?? "",
    req.repoName ?? "",
    req.taskShortId ?? "",
    req.requestedAction ?? "",
    ...req.tags,
    ...req.awaitingQuestions,
  ]
    .join(" ")
    .toLowerCase()
    .includes(needle)
}

function matchesRequestFilter(req: LiveRequestItem, filter: LiveRequestFilterMode): boolean {
  if (filter === "all") return true
  if (filter === "attention") return req.needsAttention
  return req.phase === filter
}

function streamStatusLabel(status: LiveStreamStatus): { text: string; tone: string } {
  switch (status) {
    case "live":
      return { text: "Live stream connected", tone: "good" }
    case "polling":
      return { text: "Live polling active", tone: "open" }
    case "paused":
      return { text: "Live paused", tone: "other" }
    case "error":
      return { text: "Reconnecting…", tone: "bad" }
    case "connecting":
    default:
      return { text: "Connecting…", tone: "open" }
  }
}

/** Render the UC-1 Live Requests Radar with lifecycle pipeline visualization and session swimlanes. */
export function renderLiveRequestsView(
  container: HTMLElement,
  data: LiveRequestsResponse | null,
  filterMode: LiveRequestFilterMode,
  selectedSession: string,
  query: string,
  streamStatus: LiveStreamStatus,
  cockpits: SiblingCockpits,
  loading: boolean,
  error: string | null,
  callbacks: {
    readonly onFilterChange: (mode: LiveRequestFilterMode) => void
    readonly onSessionChange: (session: string) => void
    readonly onSelectRequest: (req: LiveRequestItem) => void
    readonly onLoadSession: (sessionId: string, highlightRequestId?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
    readonly onRetry: () => void
  },
): void {
  container.replaceChildren()

  if (error && !data) {
    const box = el("section", "lc-explain-box")
    box.dataset.tone = "bad"
    box.appendChild(el("strong", "lc-explain-label", "Could not load live requests"))
    box.appendChild(el("p", "", error))
    const retry = el("button", "lc-button lc-button-small", "Retry")
    retry.type = "button"
    retry.addEventListener("click", callbacks.onRetry)
    box.appendChild(retry)
    container.appendChild(box)
    return
  }

  if (!data || loading) {
    const card = el("section", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print", "Connecting to live request stream…"))
    container.appendChild(card)
    return
  }

  const nowMs = Date.now()
  const streamMeta = streamStatusLabel(streamStatus)

  const headerRow = el("div", "live-header-row")
  const headLeft = el("div", "chip-row")
  const statusChip = el("span", "lc-meta-chip live-stream-chip")
  statusChip.dataset.tone = streamMeta.tone
  const dot = el("span", `lc-dot${streamStatus === "live" ? " is-live-pulse" : ""}`)
  dot.setAttribute("aria-hidden", "true")
  statusChip.appendChild(dot)
  statusChip.appendChild(document.createTextNode(streamMeta.text))
  headLeft.appendChild(statusChip)
  headerRow.appendChild(headLeft)

  headerRow.appendChild(
    el(
      "span",
      "lc-small-print",
      `${data.counts.sessions} active session${data.counts.sessions === 1 ? "" : "s"} · ${data.counts.needsAttention} needing attention · ${new Date(data.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
    ),
  )
  container.appendChild(headerRow)

  const phaseStrip = el("div", "lc-summary-strip")
  phaseStrip.setAttribute("role", "group")
  phaseStrip.setAttribute("aria-label", "Filter live requests by phase")
  const phaseItems: readonly {
    readonly mode: LiveRequestFilterMode
    readonly label: string
    readonly count: number
    readonly tone?: string
  }[] = [
    { mode: "all", label: "All active", count: data.counts.total },
    {
      mode: "attention",
      label: "Needs Simon",
      count: data.counts.needsAttention,
      ...(data.counts.needsAttention > 0 ? { tone: "bad" } : {}),
    },
    ...PIPELINE_STAGES.map((stage) => ({
      mode: stage.phase,
      label: stage.label,
      count: data.counts.byPhase[stage.phase],
      ...(data.counts.byPhase[stage.phase] > 0 ? { tone: stage.tone } : {}),
    })),
  ]
  for (const item of phaseItems) {
    const active = filterMode === item.mode
    const btn = el("button", "lc-summary-item")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(active))
    if (item.tone) btn.dataset.tone = item.tone
    btn.appendChild(el("span", "lc-summary-value", String(item.count)))
    btn.appendChild(el("span", "lc-summary-label", item.label))
    btn.addEventListener("click", () => callbacks.onFilterChange(active && item.mode !== "all" ? "all" : item.mode))
    phaseStrip.appendChild(btn)
  }
  container.appendChild(phaseStrip)

  if (data.sessions.length > 1) {
    const pills = el("div", "chip-row")
    const allSesBtn = el("button", "lc-choice-pill", "All sessions")
    allSesBtn.type = "button"
    allSesBtn.setAttribute("aria-pressed", String(!selectedSession))
    allSesBtn.addEventListener("click", () => callbacks.onSessionChange(""))
    pills.appendChild(allSesBtn)

    for (const ses of data.sessions.slice(0, 6)) {
      const shortSes = ses.session.length > 14 ? `${ses.session.slice(0, 12)}…` : ses.session
      const btn = el("button", "lc-choice-pill")
      btn.type = "button"
      btn.title = ses.session
      btn.setAttribute("aria-pressed", String(selectedSession === ses.session))
      btn.appendChild(document.createTextNode(`${ses.branch ? ses.branch.replace(/^session\//, "").slice(0, 14) : shortSes} `))
      btn.appendChild(el("span", "lc-mono", String(ses.requests.length)))
      btn.addEventListener("click", () => callbacks.onSessionChange(selectedSession === ses.session ? "" : ses.session))
      pills.appendChild(btn)
    }
    container.appendChild(pills)
  }

  const matchingSessions = data.sessions
    .filter((ses) => !selectedSession || ses.session === selectedSession)
    .map((ses) => ({
      ...ses,
      requests: ses.requests.filter((req) => matchesRequestFilter(req, filterMode) && matchesRequestQuery(req, query)),
    }))
    .filter((ses) => ses.requests.length > 0)

  if (matchingSessions.length === 0) {
    const empty = el("section", "lc-empty-state")
    empty.appendChild(makeEmptyIcon())
    if (data.counts.total === 0) {
      empty.appendChild(el("h2", "", "No active requests in flight"))
      empty.appendChild(
        el(
          "p",
          "lc-small-print",
          "All agent sessions are idle or concluded. New requests will appear here automatically as sessions call read_request.",
        ),
      )
    } else {
      empty.appendChild(el("h2", "", "No live requests match this filter"))
      empty.appendChild(el("p", "lc-small-print", "Switch back to All active or clear the search filter to see all in-flight work."))
      const reset = el("button", "lc-button lc-button-small", "Show all active requests")
      reset.type = "button"
      reset.addEventListener("click", () => {
        callbacks.onSessionChange("")
        callbacks.onFilterChange("all")
      })
      empty.appendChild(reset)
    }
    container.appendChild(empty)
    return
  }

  for (const ses of matchingSessions) {
    const panel = el("section", "lc-panel live-session-panel")
    const head = el("div", "lc-panel-head")
    const left = el("div", "chip-row")
    left.appendChild(makeSessionBadge(cockpits, ses.session))
    if (ses.ide) left.appendChild(makeMetaChip(ses.ide, "accent", "IDE"))
    if (ses.repoName) left.appendChild(makeMetaChip(ses.repoName, undefined, "Repo"))
    if (ses.branch) left.appendChild(makeMetaChip(ses.branch, undefined, "Branch"))
    if (ses.needsAttentionCount > 0) {
      left.appendChild(makeMetaChip(`${ses.needsAttentionCount} attention`, "bad"))
    }
    head.appendChild(left)

    const rightWrap = el("div", "chip-row")
    rightWrap.appendChild(
      el(
        "span",
        "lc-small-print",
        `${ses.requests.length} request${ses.requests.length === 1 ? "" : "s"} · ${ses.pathsCount} file${ses.pathsCount === 1 ? "" : "s"} · ${formatRelativeTime(ses.updatedAt, nowMs)}`,
      ),
    )
    const loadSesBtn = el("button", "lc-button lc-button-small", "Load session")
    loadSesBtn.type = "button"
    loadSesBtn.addEventListener("click", () => callbacks.onLoadSession(ses.session))
    rightWrap.appendChild(loadSesBtn)
    if (callbacks.onResumeSession && ses.ide) {
      const resumeBtn = el("button", "lc-button lc-button-small", `Resume in ${ses.ide}`)
      resumeBtn.type = "button"
      resumeBtn.addEventListener("click", () => callbacks.onResumeSession?.(ses.session, ses.ide))
      rightWrap.appendChild(resumeBtn)
    }
    head.appendChild(rightWrap)
    panel.appendChild(head)

    const panelBody = el("div", "lc-panel-body live-session-body")
    const grid = el("div", "ticket-grid")
    for (const req of ses.requests) {
      grid.appendChild(
        renderLiveRequestTicket(req, nowMs, cockpits, {
          onSelectRequest: callbacks.onSelectRequest,
          onLoadSession: callbacks.onLoadSession,
          ...(callbacks.onResumeSession ? { onResumeSession: callbacks.onResumeSession } : {}),
          onSelectTask: callbacks.onSelectTask,
          showSessionActions: false,
        }),
      )
    }
    panelBody.appendChild(grid)
    panel.appendChild(panelBody)
    container.appendChild(panel)
  }
}
