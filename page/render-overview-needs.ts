import type { ConflictKeepChoice } from "./action-client.js"
import { el, formatRelativeTime, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import { appendNoReplyDefaultChip, appendRequestStaleSignalChips } from "./triage-badges.js"
import { effectiveStatusOf } from "./filters.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import type { IncidentOverviewItem } from "./render-incidents.js"
import { renderBlockedTaskNeedRow, renderConflictNeedRow, renderIncidentNeedRow } from "./render-overview-needs-rows.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import { formatLocalLiveBadge, primarySessionAction } from "./render-request-ticket.js"
import type { LiveRequestItem } from "./render-requests.js"
import type { TaskOverviewItem } from "./types.js"

const MAX_OVERVIEW_LIVE_ATTENTION = 3
const MAX_OVERVIEW_HUMAN_HANDOFFS = 3
const MAX_OVERVIEW_CONFLICTS = 3
const MAX_OVERVIEW_BLOCKED = 2
const MAX_OVERVIEW_INCIDENTS = 2
const ACTIVE_LIVE_WINDOW_MS = 2 * 60 * 60_000

export interface OverviewNeedsCallbacks {
  readonly onSelectTask: (taskId: string) => void
  readonly onLaunchTask: (task: TaskOverviewItem) => void
  readonly onHandBackTask: (task: TaskOverviewItem) => void
  readonly onSelectLiveRequest: (req: LiveRequestItem) => void
  readonly onAcceptLiveRequest?: (req: LiveRequestItem) => void
  readonly onFocusSession?: (sessionId: string, ide?: string) => void
  readonly onResumeSession: (sessionId: string, ide?: string) => void
  readonly onSelectIncident: (inc: IncidentOverviewItem) => void
  readonly onResolveConflict?: (conflict: ParkedConflictSummary, keep: ConflictKeepChoice) => void
  readonly onOpenLiveAttention: () => void
  readonly onOpenTasksFilter: (preset: "all" | "human" | "open" | "waiting" | "backlog") => void
  readonly onOpenBackend: () => void
}

export function phaseBadgeForLive(req: LiveRequestItem): HTMLSpanElement {
  switch (req.phase) {
    case "question":
      return makeTelemetryTag("Question", "st-drifted")
    case "blocked":
      return makeTelemetryTag("Blocked", "st-drifted")
    case "judgement-needed":
      return makeTelemetryTag("Judgement", "st-stale")
    case "unvalidated":
      return makeTelemetryTag("Unvalidated", "st-drifted")
    case "reading":
      return makeTelemetryTag("Reading", "st-unimplemented")
    case "validated":
      return makeTelemetryTag("Validated", "st-aligned")
    default:
      return makeTelemetryTag("Working", "st-stale")
  }
}

function snippetForLiveAttention(req: LiveRequestItem): string {
  if (req.awaitingQuestions.length > 0) return truncateText(req.awaitingQuestions[0]!, 150)
  if (req.ambiguity) return truncateText(req.ambiguity.text, 150)
  if (req.validation?.evidence) return truncateText(req.validation.evidence, 150)
  if (req.requestedAction && req.requestedAction !== req.title) return truncateText(req.requestedAction, 150)
  return ""
}

function compareReadyForHost(localHost: string | undefined): (a: TaskOverviewItem, b: TaskOverviewItem) => number {
  const normalized = localHost?.trim()
  const score = (task: TaskOverviewItem): number => {
    const targetHost = task.handoff?.host ?? task.delivery?.host
    const hostScore = !targetHost ? 1 : normalized && targetHost === normalized ? 0 : 2
    const agentHandoffBoost = task.handoff?.to === "agent" ? 0 : 1
    return hostScore * 10 + agentHandoffBoost
  }
  return (a, b) => score(a) - score(b) || b.updatedAt.localeCompare(a.updatedAt)
}

/**
 * Render Focal #1 (`Needs you now`) on the `Overview` workspace (`SRQ-RAT-212`, `SRQ-RAT-214`),
 * giving every waiting item a clear in-UI pathway to provide what is needed.
 */
export function renderOverviewNeedsSection(input: {
  readonly tasks: readonly TaskOverviewItem[]
  readonly liveRequests: readonly LiveRequestItem[]
  readonly incidents: readonly IncidentOverviewItem[]
  readonly parkedConflictsCount: number
  readonly conflicts: readonly ParkedConflictSummary[]
  readonly localHost?: string
  readonly nowMs: number
  readonly callbacks: OverviewNeedsCallbacks
}): HTMLElement {
  const { tasks, liveRequests, incidents, parkedConflictsCount, conflicts, localHost, nowMs, callbacks } = input

  const liveAttention = liveRequests
    .filter((req) => req.needsAttention)
    .sort((a, b) => {
      const aFresh = Number.isFinite(Date.parse(a.updatedAt)) && nowMs - Date.parse(a.updatedAt) < ACTIVE_LIVE_WINDOW_MS ? 0 : 1
      const bFresh = Number.isFinite(Date.parse(b.updatedAt)) && nowMs - Date.parse(b.updatedAt) < ACTIVE_LIVE_WINDOW_MS ? 0 : 1
      if (aFresh !== bFresh) return aFresh - bFresh
      return b.updatedAt.localeCompare(a.updatedAt)
    })
  const humanHandoffs = tasks
    .filter((item) => effectiveStatusOf(item) === "blocked" && item.holdReasons.includes("human-handoff"))
    .sort(compareReadyForHost(localHost))
  const otherBlocked = tasks.filter(
    (item) => effectiveStatusOf(item) === "blocked" && !item.holdReasons.includes("human-handoff"),
  )
  const activeIncidents = incidents.filter((inc) => inc.status !== "resolved")

  const needsYouTotal =
    liveAttention.length + humanHandoffs.length + activeIncidents.length + parkedConflictsCount + otherBlocked.length

  if (needsYouTotal === 0) {
    const calm = el("section", "lc-card is-compact overview-calm-note")
    calm.dataset.overviewSection = "needs-you"
    const row = el("div", "overview-calm-row")
    const left = el("div", "chip-row")
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.tone = "good"
    left.appendChild(dot)
    left.appendChild(el("strong", "", "All clear right now"))
    row.appendChild(left)
    row.appendChild(
      el(
        "span",
        "lc-small-print",
        "No live agent questions, human handovers, active incidents, or sync conflicts are waiting on you.",
      ),
    )
    calm.appendChild(row)
    return calm
  }

  const panel = el("section", "lc-panel lc-attn-primary")
  panel.dataset.overviewSection = "needs-you"
  panel.setAttribute("aria-label", "Items needing your attention")

  const head = el("div", "lc-panel-head")
  const headLeft = el("div", "chip-row")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = "bad"
  headLeft.appendChild(dot)
  headLeft.appendChild(el("h2", "", "Needs you now"))
  const badge = el("span", "lc-count", String(needsYouTotal))
  badge.dataset.tone = "bad"
  headLeft.appendChild(badge)
  head.appendChild(headLeft)

  const summaryParts: string[] = []
  if (liveAttention.length > 0) summaryParts.push(`${liveAttention.length} live`)
  if (humanHandoffs.length > 0) {
    summaryParts.push(`${humanHandoffs.length} human handover${humanHandoffs.length === 1 ? "" : "s"}`)
  }
  if (activeIncidents.length > 0) {
    summaryParts.push(`${activeIncidents.length} incident${activeIncidents.length === 1 ? "" : "s"}`)
  }
  if (parkedConflictsCount > 0) {
    summaryParts.push(`${parkedConflictsCount} sync conflict${parkedConflictsCount === 1 ? "" : "s"}`)
  }
  if (otherBlocked.length > 0) summaryParts.push(`${otherBlocked.length} blocked`)
  head.appendChild(el("span", "lc-small-print", summaryParts.join(" · ")))
  panel.appendChild(head)

  const body = el("div", "lc-panel-body overview-panel-body")
  const list = el("ul", "lc-row-list overview-action-list")

  for (const req of liveAttention.slice(0, MAX_OVERVIEW_LIVE_ATTENTION)) {
    const li = el("li", "overview-action-item is-compact")
    li.dataset.attentionKind = "live"

    const main = el("div", "overview-item-main")
    const meta = el("div", "chip-row")
    meta.appendChild(phaseBadgeForLive(req))
    const liveBadge = formatLocalLiveBadge(req.localControl)
    if (liveBadge) meta.appendChild(makeMetaChip(liveBadge.label, liveBadge.tone))
    appendNoReplyDefaultChip(meta, req.noReplyDefault)
    appendRequestStaleSignalChips(meta, req.staleSignals)
    if (req.ide) meta.appendChild(makeMetaChip(req.ide, "accent"))
    if (req.repoName) meta.appendChild(makeMetaChip(req.repoName))
    meta.appendChild(el("span", "lc-small-print", formatRelativeTime(req.updatedAt, nowMs)))
    main.appendChild(meta)

    const titleBtn = el("button", "lc-text-button overview-item-title", req.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectLiveRequest(req))
    main.appendChild(titleBtn)

    const snippet = snippetForLiveAttention(req)
    if (snippet) main.appendChild(el("p", "lc-small-print overview-snippet", snippet))
    li.appendChild(main)

    const actions = el("div", "overview-row-actions")
    const respondBtn = el("button", "lc-button lc-button-small", "Respond…")
    respondBtn.type = "button"
    respondBtn.dataset.action = "live-respond"
    respondBtn.addEventListener("click", () => callbacks.onSelectLiveRequest(req))
    actions.appendChild(respondBtn)

    if (req.phase === "judgement-needed" && callbacks.onAcceptLiveRequest) {
      const acceptBtn = el("button", "lc-button lc-button-small", "Accept")
      acceptBtn.type = "button"
      acceptBtn.dataset.action = "live-quick-accept"
      acceptBtn.addEventListener("click", () => callbacks.onAcceptLiveRequest?.(req))
      actions.appendChild(acceptBtn)
    } else {
      const primaryAction = primarySessionAction(req.ide, req.localControl)
      if (primaryAction?.kind === "focus" && callbacks.onFocusSession) {
        const focusBtn = el("button", "lc-button lc-button-small", primaryAction.label)
        focusBtn.type = "button"
        focusBtn.dataset.action = "live-focus-session"
        focusBtn.addEventListener("click", () => callbacks.onFocusSession?.(req.session, req.ide))
        actions.appendChild(focusBtn)
      } else if (primaryAction?.kind === "resume" && req.ide) {
        const resumeBtn = el("button", "lc-button lc-button-small", primaryAction.label)
        resumeBtn.type = "button"
        resumeBtn.addEventListener("click", () => callbacks.onResumeSession(req.session, req.ide))
        actions.appendChild(resumeBtn)
      }
    }
    li.appendChild(actions)
    list.appendChild(li)
  }

  for (const task of humanHandoffs.slice(0, MAX_OVERVIEW_HUMAN_HANDOFFS)) {
    const li = el("li", "overview-action-item is-compact")
    li.dataset.attentionKind = "human-handoff"

    const main = el("div", "overview-item-main")
    const meta = el("div", "chip-row")
    meta.appendChild(makeTelemetryTag("Needs human", "st-drifted"))
    meta.appendChild(el("span", "lc-mono lc-small-print", task.shortId))
    const proj = el("span", "lc-kind-badge is-quiet", task.project)
    proj.dataset.kind = "system"
    meta.appendChild(proj)
    if (task.handoff?.host) {
      const isLocal = Boolean(localHost && task.handoff.host === localHost)
      meta.appendChild(makeMetaChip(isLocal ? "This host" : `@ ${task.handoff.host}`, isLocal ? "good" : "warn", "Host"))
    }
    if (task.verificationSummary.total > 0) {
      meta.appendChild(
        makeMetaChip(`${task.verificationSummary.passed}/${task.verificationSummary.total}`, undefined, "Checks"),
      )
    }
    meta.appendChild(el("span", "lc-small-print", formatRelativeTime(task.updatedAt, nowMs)))
    main.appendChild(meta)

    const titleBtn = el("button", "lc-text-button overview-item-title", task.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
    main.appendChild(titleBtn)

    if (task.handoff?.summary) {
      main.appendChild(el("p", "lc-small-print overview-snippet", truncateText(task.handoff.summary, 160)))
    }
    const linksRow = renderTaskLinkChipsRow(task.links, {
      maxInline: 3,
      onShowMore: () => callbacks.onSelectTask(task.id),
    })
    if (linksRow) main.appendChild(linksRow)
    li.appendChild(main)

    const actions = el("div", "overview-row-actions")
    const respondBtn = el("button", "lc-button lc-button-small", "Respond…")
    respondBtn.type = "button"
    respondBtn.dataset.action = "human-respond"
    respondBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
    actions.appendChild(respondBtn)

    const handBackBtn = el("button", "lc-button lc-button-small", "Hand back…")
    handBackBtn.type = "button"
    handBackBtn.dataset.action = "hand-back"
    handBackBtn.addEventListener("click", () => callbacks.onHandBackTask(task))
    actions.appendChild(handBackBtn)
    li.appendChild(actions)
    list.appendChild(li)
  }

  for (const inc of activeIncidents.slice(0, MAX_OVERVIEW_INCIDENTS)) {
    list.appendChild(renderIncidentNeedRow(inc, nowMs, callbacks))
  }

  if (conflicts.length > 0 && callbacks.onResolveConflict) {
    for (const conflict of conflicts.slice(0, MAX_OVERVIEW_CONFLICTS)) {
      list.appendChild(renderConflictNeedRow(conflict, nowMs, callbacks))
    }
  } else if (parkedConflictsCount > 0) {
    const li = el("li", "overview-action-item is-compact")
    li.dataset.attentionKind = "conflict"
    const main = el("div", "overview-item-main")
    const meta = el("div", "chip-row")
    meta.appendChild(makeTelemetryTag("Sync conflict", "st-stale"))
    main.appendChild(meta)
    main.appendChild(
      el("div", "overview-item-title", `${parkedConflictsCount} parked offline sync conflict${parkedConflictsCount === 1 ? "" : "s"}`),
    )
    main.appendChild(el("p", "lc-small-print overview-snippet", "Resolve parked conflicts in Storage Backends."))
    li.appendChild(main)

    const actions = el("div", "overview-row-actions")
    const backendBtn = el("button", "lc-button lc-button-small", "Resolve in Backend")
    backendBtn.type = "button"
    backendBtn.addEventListener("click", callbacks.onOpenBackend)
    actions.appendChild(backendBtn)
    li.appendChild(actions)
    list.appendChild(li)
  }

  for (const task of otherBlocked.slice(0, MAX_OVERVIEW_BLOCKED)) {
    list.appendChild(renderBlockedTaskNeedRow(task, callbacks))
  }

  body.appendChild(list)

  const overflowLinks = el("div", "chip-row overview-overflow-row")
  if (liveAttention.length > MAX_OVERVIEW_LIVE_ATTENTION) {
    const btn = el("button", "lc-text-button", `View all ${liveAttention.length} waiting live requests →`)
    btn.type = "button"
    btn.addEventListener("click", callbacks.onOpenLiveAttention)
    overflowLinks.appendChild(btn)
  }
  if (humanHandoffs.length > MAX_OVERVIEW_HUMAN_HANDOFFS) {
    const btn = el("button", "lc-text-button", `View all ${humanHandoffs.length} human handovers →`)
    btn.type = "button"
    btn.addEventListener("click", () => callbacks.onOpenTasksFilter("human"))
    overflowLinks.appendChild(btn)
  }
  if (parkedConflictsCount > MAX_OVERVIEW_CONFLICTS) {
    const btn = el("button", "lc-text-button", `All ${parkedConflictsCount} conflicts in Backend →`)
    btn.type = "button"
    btn.addEventListener("click", callbacks.onOpenBackend)
    overflowLinks.appendChild(btn)
  }
  if (overflowLinks.childElementCount > 0) body.appendChild(overflowLinks)

  panel.appendChild(body)
  return panel
}
