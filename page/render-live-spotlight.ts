import { makeRequirementBadge } from "./cockpit-urls.js"
import { el, formatRelativeTime, formatTimestamp, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import {
  appendLiveRequestContextChips,
  buildLiveContextSummaryLine,
  openHoldsOf,
} from "./render-decision-context.js"
import {
  formatCompactRequestId,
  formatConciseBranch,
  phaseLabel,
  primarySessionAction,
  telemetryClassForPhase,
  type LiveRequestItem,
} from "./render-request-ticket.js"
import type { SiblingCockpits, TaskOverviewItem } from "./types.js"

/** Render a spotlight card for a live request needing the developer (leads with question/ambiguity/evidence + direct Respond pathway). */
export function renderLiveAttentionCard(
  req: LiveRequestItem,
  nowMs: number,
  cockpits: SiblingCockpits,
  callbacks: {
    readonly onSelectRequest: (req: LiveRequestItem) => void
    readonly onLoadSession: (sessionId: string, highlightRequestId?: string) => void
    readonly onFocusSession?: (sessionId: string, ide?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
  },
  claimedTasks: readonly TaskOverviewItem[] = [],
): HTMLElement {
  const card = el("article", "lc-card is-compact live-spotlight-card lc-attn-primary")
  card.dataset.requestId = req.id
  card.dataset.tone = req.phase === "judgement-needed" ? "warn" : "bad"

  const top = el("div", "drawer-section-head")
  const meta = el("div", "chip-row")
  meta.appendChild(makeTelemetryTag(phaseLabel(req.phase), telemetryClassForPhase(req.phase)))
  appendLiveRequestContextChips(meta, req, 4)
  if (req.ide) meta.appendChild(makeMetaChip(req.ide, "accent"))
  if (req.repoName) meta.appendChild(makeMetaChip(req.repoName))
  const idChip = el("span", "lc-mono lc-small-print", formatCompactRequestId(req.id))
  idChip.title = req.id
  meta.appendChild(idChip)
  top.appendChild(meta)

  const activityIso = req.triage?.lastActivityAt ?? req.updatedAt
  const age = el("time", "lc-small-print", formatRelativeTime(activityIso, nowMs))
  age.dateTime = activityIso
  age.title = `Started ${formatTimestamp(req.receivedAt)} · Last activity ${formatTimestamp(activityIso)}`
  top.appendChild(age)
  card.appendChild(top)

  const titleBtn = el("button", "lc-text-button live-spotlight-title", req.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectRequest(req))
  card.appendChild(titleBtn)

  const openHolds = openHoldsOf(req)
  if (openHolds.length > 0) {
    const hBox = el("div", "lc-explain-box")
    hBox.dataset.tone = "bad"
    hBox.dataset.spotlightHold = req.id
    const extra = openHolds.length > 1 ? ` (+${openHolds.length - 1} more)` : ""
    hBox.appendChild(el("p", "note-body", `Hold: ${truncateText(openHolds[0]!.operation, 200)}${extra}`))
    card.appendChild(hBox)
  }

  if (req.awaitingQuestions.length > 0) {
    const qBox = el("div", "lc-explain-box")
    qBox.dataset.tone = "bad"
    const extra = req.awaitingQuestions.length > 1 ? ` (+${req.awaitingQuestions.length - 1} more)` : ""
    qBox.appendChild(el("p", "note-body", `${truncateText(req.awaitingQuestions[0]!, 220)}${extra}`))
    card.appendChild(qBox)
  } else if (req.ambiguity) {
    const aBox = el("div", "lc-explain-box")
    aBox.dataset.tone = req.ambiguity.verdict === "blocking" ? "bad" : "warn"
    aBox.appendChild(el("p", "note-body", truncateText(req.ambiguity.text, 220)))
    card.appendChild(aBox)
  } else if (req.validation?.evidence) {
    card.appendChild(el("p", "lc-small-print ticket-note", truncateText(req.validation.evidence, 220)))
  } else if (openHolds.length === 0 && req.requestedAction && req.requestedAction !== req.title) {
    card.appendChild(el("p", "lc-small-print ticket-note", truncateText(req.requestedAction, 180)))
  }

  const contextLine = buildLiveContextSummaryLine(req, nowMs)
  if (contextLine) {
    const ctxEl = el("p", "lc-small-print decision-context-line", contextLine)
    ctxEl.dataset.liveContextSummary = req.id
    card.appendChild(ctxEl)
  }

  const contextChips = el("div", "chip-row")
  const branchLabel = formatConciseBranch(req.branch, req.session)
  if (branchLabel) contextChips.appendChild(makeMetaChip(branchLabel, undefined, "Branch"))
  if (req.pathsCount > 0) {
    contextChips.appendChild(makeMetaChip(`${req.pathsCount} file${req.pathsCount === 1 ? "" : "s"}`, undefined, "Touched"))
  }
  const shownTaskIds = new Set<string>()
  for (const task of claimedTasks.slice(0, 3)) {
    shownTaskIds.add(task.id)
    const taskBtn = el("button", "lc-text-button lc-mono", task.shortId)
    taskBtn.type = "button"
    taskBtn.title = `Claimed ongoing task: ${task.shortId} · ${task.title}`
    taskBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
    contextChips.appendChild(taskBtn)
  }
  if (req.taskId && req.taskShortId && !shownTaskIds.has(req.taskId)) {
    const taskBtn = el("button", "lc-text-button lc-mono", `Task ${req.taskShortId}`)
    taskBtn.type = "button"
    taskBtn.addEventListener("click", () => callbacks.onSelectTask(req.taskId!))
    contextChips.appendChild(taskBtn)
  }
  for (const ref of req.requirements.slice(0, 1)) {
    for (const id of (ref.srqs ?? []).slice(0, 2)) {
      contextChips.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    }
  }
  if (contextChips.childElementCount > 0) card.appendChild(contextChips)

  const actions = el("div", "chip-row live-spotlight-actions")
  const respondBtn = el("button", "lc-button lc-button-small", "Respond…")
  respondBtn.type = "button"
  respondBtn.dataset.action = "live-respond"
  respondBtn.addEventListener("click", () => callbacks.onSelectRequest(req))
  actions.appendChild(respondBtn)

  const primaryAction = primarySessionAction(req.ide, req.localControl)
  if (primaryAction?.kind === "focus" && callbacks.onFocusSession) {
    const focusBtn = el("button", "lc-button lc-button-small", primaryAction.label)
    focusBtn.type = "button"
    focusBtn.dataset.action = "live-focus-session"
    focusBtn.addEventListener("click", () => callbacks.onFocusSession?.(req.session, req.ide))
    actions.appendChild(focusBtn)
  } else if (primaryAction?.kind === "resume" && callbacks.onResumeSession && req.ide) {
    const resumeBtn = el("button", "lc-button lc-button-small", primaryAction.label)
    resumeBtn.type = "button"
    resumeBtn.addEventListener("click", () => callbacks.onResumeSession?.(req.session, req.ide))
    actions.appendChild(resumeBtn)
  }
  const timelineBtn = el("button", "lc-button lc-button-small", "Timeline")
  timelineBtn.type = "button"
  timelineBtn.addEventListener("click", () => callbacks.onLoadSession(req.session, req.id))
  actions.appendChild(timelineBtn)
  card.appendChild(actions)

  return card
}
