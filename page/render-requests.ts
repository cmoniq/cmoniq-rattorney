import { el, makeEmptyIcon, makeLoadingState } from "./element.js"
import { correlateRunningWithLive } from "./live-task-relation.js"
import { renderLiveHeaderRow, renderLivePhaseStrip, renderLiveSessionFilterBar } from "./render-live-filters.js"
import { renderExternalOngoingList, renderSessionRowList } from "./render-live-sessions.js"
import { renderLiveAttentionCard } from "./render-live-spotlight.js"
import type {
  LiveRequestFilterMode,
  LiveRequestItem,
  LiveRequestPhase,
  LiveRequestsCounts,
  LiveRequestsResponse,
  LiveSessionGroup,
  LiveStreamStatus,
} from "./render-request-ticket.js"
import type { LaunchDispatcherInfo, SiblingCockpits, TaskOverviewItem, WorkerStatusView } from "./types.js"

export type {
  LiveRequestFilterMode,
  LiveRequestItem,
  LiveRequestPhase,
  LiveRequestsCounts,
  LiveRequestsResponse,
  LiveSessionGroup,
  LiveStreamStatus,
}

/** Sessions without updates for 2+ hours fold under Stale so live runs stay clear (`SRQ-RAT-212`). */
export const STALE_LIVE_SESSION_MS = 2 * 60 * 60_000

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

function matchesIdeFilter(ses: LiveSessionGroup, selectedFilter: string): boolean {
  if (!selectedFilter) return true
  if (selectedFilter.startsWith("ide:")) {
    return (ses.ide ?? "unknown") === selectedFilter.slice("ide:".length)
  }
  if (selectedFilter.startsWith("repo:")) {
    return (ses.repoName ?? "unknown") === selectedFilter.slice("repo:".length)
  }
  return ses.session === selectedFilter
}

function isStaleSession(ses: LiveSessionGroup, nowMs: number): boolean {
  const ts = Date.parse(ses.updatedAt)
  if (!Number.isFinite(ts)) return false
  return nowMs - ts >= STALE_LIVE_SESSION_MS
}

/**
 * Render the triage-first Live Requests workspace (`SRQ-RAT-212`):
 * - Non-zero phase filter bar + meaningful IDE/repo pills (zero `main 1` duplication)
 * - Focal #1 `Needs you` spotlight leading with the question/ambiguity/evidence
 * - Compact flat `Active sessions` list (`< 2h`, zero nested cards)
 * - Folded `Stale sessions (> 2h)` section auto-expanding when filters/search match
 */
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
    readonly onFocusSession?: (sessionId: string, ide?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
    readonly onRetry: () => void
  },
  nowMs: number = Date.now(),
  tasks: readonly TaskOverviewItem[] = [],
  dispatcher?: LaunchDispatcherInfo,
  workers?: readonly WorkerStatusView[],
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
    container.appendChild(makeLoadingState("Loading live requests…"))
    return
  }

  const freshSessionsTotal = data.sessions.filter((ses) => !isStaleSession(ses, nowMs)).length
  const staleSessionsTotal = data.sessions.length - freshSessionsTotal
  const correlation = correlateRunningWithLive(tasks, data.sessions, nowMs, STALE_LIVE_SESSION_MS, dispatcher, workers)
  const externalMatches = correlation.externalOngoingTasks.filter((ext) => {
    const needle = query.trim().toLowerCase()
    if (!needle) return true
    return [ext.task.shortId, ext.task.title, ext.task.project, ext.label, ext.detail, ext.task.claim?.sessionId ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(needle)
  })

  container.appendChild(
    renderLiveHeaderRow(data, streamStatus, freshSessionsTotal, staleSessionsTotal, correlation.externalOngoingTasks.length),
  )
  container.appendChild(renderLivePhaseStrip(data, filterMode, callbacks.onFilterChange))
  const filterBar = renderLiveSessionFilterBar(data, selectedSession, callbacks.onSessionChange)
  if (filterBar) container.appendChild(filterBar)

  const matchingSessions = data.sessions
    .filter((ses) => matchesIdeFilter(ses, selectedSession))
    .map((ses) => ({
      ...ses,
      requests: ses.requests.filter((req) => matchesRequestFilter(req, filterMode) && matchesRequestQuery(req, query)),
    }))
    .filter((ses) => ses.requests.length > 0)

  const showExternal = !selectedSession && filterMode === "all" && externalMatches.length > 0

  if (matchingSessions.length === 0 && !showExternal) {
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

  const spotlightRequests: LiveRequestItem[] = []
  const activeSessions: LiveSessionGroup[] = []
  const staleSessions: LiveSessionGroup[] = []

  for (const ses of matchingSessions) {
    const attentionReqs = ses.requests.filter((req) => req.needsAttention)
    const remainingReqs = ses.requests.filter((req) => !req.needsAttention)
    spotlightRequests.push(...attentionReqs)

    if (remainingReqs.length > 0) {
      const restSession: LiveSessionGroup = { ...ses, requests: remainingReqs }
      if (isStaleSession(ses, nowMs)) staleSessions.push(restSession)
      else activeSessions.push(restSession)
    }
  }

  // Tier 1 — Needs you spotlight (Focal #1)
  if (spotlightRequests.length > 0) {
    const spotlightSec = el("section", "task-status-section live-spotlight-section")
    spotlightSec.dataset.liveSection = "needs-you"
    spotlightSec.setAttribute("aria-label", "Live requests needing you")

    const head = el("div", "task-status-head")
    const left = el("div", "chip-row")
    const sDot = el("span", "lc-dot")
    sDot.setAttribute("aria-hidden", "true")
    sDot.dataset.tone = "bad"
    left.appendChild(sDot)
    left.appendChild(el("h3", "lc-group-label", "Needs you"))
    const cnt = el("span", "lc-count", String(spotlightRequests.length))
    cnt.dataset.tone = "bad"
    left.appendChild(cnt)
    head.appendChild(left)
    head.appendChild(el("span", "lc-small-print", "Waiting on clarification, judgement, or unblock"))
    spotlightSec.appendChild(head)

    const grid = el("div", "live-spotlight-grid")
    grid.dataset.count = String(spotlightRequests.length)
    for (const req of spotlightRequests) {
      grid.appendChild(
        renderLiveAttentionCard(
          req,
          nowMs,
          cockpits,
          {
            onSelectRequest: callbacks.onSelectRequest,
            onLoadSession: callbacks.onLoadSession,
            ...(callbacks.onFocusSession ? { onFocusSession: callbacks.onFocusSession } : {}),
            ...(callbacks.onResumeSession ? { onResumeSession: callbacks.onResumeSession } : {}),
            onSelectTask: callbacks.onSelectTask,
          },
          correlation.tasksBySession.get(req.session) ?? [],
        ),
      )
    }
    spotlightSec.appendChild(grid)
    container.appendChild(spotlightSec)
  }

  // Tier 2 — Active sessions (< 2h, flat row list — zero nested bordered cards)
  if (activeSessions.length > 0) {
    const panel = el("section", "lc-panel lc-attn-option")
    panel.dataset.liveSection = "active-sessions"
    panel.setAttribute("aria-label", "Active sessions")

    const head = el("div", "lc-panel-head")
    const left = el("div", "chip-row")
    const aDot = el("span", "lc-dot")
    aDot.setAttribute("aria-hidden", "true")
    aDot.dataset.tone = "warn"
    left.appendChild(aDot)
    left.appendChild(el("h3", "lc-group-label", "Active sessions"))
    left.appendChild(el("span", "lc-count", String(activeSessions.length)))
    head.appendChild(left)
    head.appendChild(el("span", "lc-small-print", "Updated in the last 2 hours"))
    panel.appendChild(head)

    const body = el("div", "lc-panel-body overview-panel-body")
    body.appendChild(renderSessionRowList(activeSessions, nowMs, correlation.tasksBySession, callbacks))
    panel.appendChild(body)
    container.appendChild(panel)
  }

  // Tier 2b — Ongoing tasks running outside local IDE Live (e.g. autonomous supervisor or expired lease)
  if (showExternal) {
    const extFold = el("details", "lc-fold-card task-status-fold lc-attn-option")
    extFold.dataset.liveSection = "external-running"
    extFold.open = Boolean(query.trim() || externalMatches.length <= 5)

    const summary = el("summary", "task-status-fold-summary")
    const left = el("span", "chip-row")
    const extDot = el("span", "lc-dot")
    extDot.setAttribute("aria-hidden", "true")
    extDot.dataset.tone = "open"
    left.appendChild(extDot)
    left.appendChild(el("strong", "", "Running outside local Live"))
    left.appendChild(el("span", "lc-count", String(externalMatches.length)))
    summary.appendChild(left)
    summary.appendChild(
      el(
        "span",
        "lc-small-print",
        dispatcher?.enabled ? `${dispatcher.label} or non-local claims` : "Autonomous or non-local claims",
      ),
    )
    extFold.appendChild(summary)

    const extBody = el("div", "lc-fold-card-body overview-panel-body")
    extBody.appendChild(renderExternalOngoingList(externalMatches, nowMs, callbacks.onSelectTask))
    extFold.appendChild(extBody)
    container.appendChild(extFold)
  }

  // Tier 3 — Stale sessions (>= 2h, collapsed fold-card auto-expanding on search/filter)
  if (staleSessions.length > 0) {
    const fold = el("details", "lc-fold-card task-status-fold lc-attn-quiet")
    fold.dataset.liveSection = "stale-sessions"
    fold.open = Boolean(query.trim() || selectedSession || filterMode !== "all" || (spotlightRequests.length === 0 && activeSessions.length === 0))

    const summary = el("summary", "task-status-fold-summary")
    const left = el("span", "chip-row")
    const stDot = el("span", "lc-dot")
    stDot.setAttribute("aria-hidden", "true")
    stDot.dataset.tone = "other"
    left.appendChild(stDot)
    left.appendChild(el("strong", "", "Stale / idle sessions"))
    left.appendChild(el("span", "lc-count", String(staleSessions.length)))
    summary.appendChild(left)
    summary.appendChild(el("span", "lc-small-print", "No update for 2+ hours"))
    fold.appendChild(summary)

    const foldBody = el("div", "lc-fold-card-body overview-panel-body")
    foldBody.appendChild(renderSessionRowList(staleSessions, nowMs, correlation.tasksBySession, callbacks))
    fold.appendChild(foldBody)
    container.appendChild(fold)
  }
}
