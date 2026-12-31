import { resumeSessionInIdeClient } from "./action-client.js"
import { makeRequirementBadge, makeSessionBadge } from "./cockpit-urls.js"
export { resumeSessionInIdeClient }
import type { DetailDrawerController } from "./drawer-controller.js"
import { el, formatRelativeTime, formatTimestamp, makeLoadingState, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import {
  formatCompactRequestId,
  formatConciseBranch,
  formatLocalLiveBadge,
  primarySessionAction,
  type LiveRequestPhase,
  type LocalSessionControlSummary,
} from "./render-request-ticket.js"
import type { RequirementRefs, SiblingCockpits } from "./types.js"

export interface SessionTurnRequest {
  readonly id: string
  readonly title: string
  readonly state: string
  readonly phase: LiveRequestPhase | "accepted" | "superseded"
  readonly requestedAction?: string
  readonly expectedResult?: string
  readonly higherGoal?: string
  readonly awaitingQuestions: readonly string[]
  readonly ambiguity?: { readonly text: string; readonly verdict: "blocking" | "unimportant" }
  readonly validation?: { readonly verdict: "completed" | "judgement needed"; readonly evidence?: string }
  readonly decision?: { readonly kind: "accepted" | "superseded"; readonly at: string; readonly reason?: string; readonly commit?: string }
  readonly taskId?: string
  readonly taskShortId?: string
  readonly incidentId?: string
  readonly continues?: string
  readonly requirements: readonly RequirementRefs[]
}

export interface SessionMessageTurn {
  readonly id: string
  readonly index?: number
  readonly stamp: string
  readonly receivedAt: string
  readonly updatedAt: string
  readonly state: string
  readonly origin?: string
  readonly ide?: string
  readonly branch?: string
  readonly repoName?: string
  readonly prompt: string
  readonly chatOnly: boolean
  readonly chatNote?: string
  readonly facts?: string
  readonly paths: readonly string[]
  readonly requests: readonly SessionTurnRequest[]
}

export interface SessionTimelineResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly counts: {
    readonly messages: number
    readonly requests: number
    readonly openRequests: number
    readonly decidedRequests: number
    readonly touchedPaths: number
  }
  readonly touchedPaths: readonly string[]
  readonly messages: readonly SessionMessageTurn[]
  readonly localControl?: LocalSessionControlSummary
}

function telemetryClassForPhase(phase: SessionTurnRequest["phase"]): string {
  switch (phase) {
    case "accepted":
    case "validated":
      return "st-aligned"
    case "superseded":
      return "st-quiet"
    case "question":
    case "blocked":
    case "unvalidated":
      return "st-drifted"
    case "working":
    case "judgement-needed":
      return "st-stale"
    case "reading":
      return "st-unimplemented"
  }
}

function makeSection(title: string): HTMLElement {
  const sec = el("section", "drawer-section")
  sec.appendChild(el("h3", "lc-group-label", title))
  return sec
}

/** Summarize `<task-notification>` XML blocks cleanly so raw XML never floods session turns (`SRQ-RAT-212`). */
export function parseXmlTaskNotification(prompt: string): { readonly label: string } | undefined {
  if (!prompt.includes("<task-notification>")) return undefined
  const summaryMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(prompt)
  const statusMatch = /<status>([\s\S]*?)<\/status>/i.exec(prompt)
  const summary = summaryMatch?.[1]?.replace(/\s+/g, " ").trim()
  const status = statusMatch?.[1]?.replace(/\s+/g, " ").trim()
  const showStatus = Boolean(status && (!summary || !summary.toLowerCase().includes(status.toLowerCase())))
  const parts = [summary ? truncateText(summary, 96) : "Background task notification", showStatus ? `(${status})` : ""].filter(Boolean)
  return { label: parts.join(" ") }
}

function renderRequestCard(
  req: SessionTurnRequest,
  highlighted: boolean,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
): HTMLElement {
  const card = el("div", `lc-card is-compact${highlighted ? " is-selected" : ""}`)
  if (highlighted) card.setAttribute("aria-current", "true")

  const head = el("div", "drawer-section-head")
  const left = el("div", "chip-row")
  left.appendChild(makeTelemetryTag(req.phase === "judgement-needed" ? "judgement" : req.phase, telemetryClassForPhase(req.phase)))
  left.appendChild(el("strong", "", req.title))
  head.appendChild(left)
  const reqIdSpan = el("span", "lc-mono lc-small-print", formatCompactRequestId(req.id))
  reqIdSpan.title = req.id
  head.appendChild(reqIdSpan)
  card.appendChild(head)

  const chips = el("div", "chip-row")
  if (req.taskId && req.taskShortId) {
    const taskBtn = el("button", "lc-button lc-button-small", `Task ${req.taskShortId}`)
    taskBtn.type = "button"
    taskBtn.addEventListener("click", () => onSelectTask(req.taskId!))
    chips.appendChild(taskBtn)
  }
  if (req.decision) {
    chips.appendChild(makeMetaChip(req.decision.kind, req.decision.kind === "accepted" ? "good" : "other", "Decision"))
    if (req.decision.commit) chips.appendChild(makeMetaChip(req.decision.commit.slice(0, 8), undefined, "Commit"))
  }
  if (req.validation) {
    chips.appendChild(makeMetaChip(req.validation.verdict, req.validation.verdict === "completed" ? "good" : "warn", "Validation"))
  }
  for (const ref of req.requirements) {
    for (const id of ref.srqs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    for (const id of ref.ucs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "uc", id))
  }
  if (chips.childElementCount > 0) card.appendChild(chips)

  if (req.awaitingQuestions.length > 0) {
    const box = el("div", "lc-explain-box")
    box.dataset.tone = "bad"
    box.appendChild(el("p", "note-body", `Question: ${req.awaitingQuestions.join(" | ")}`))
    card.appendChild(box)
  }
  if (req.requestedAction && req.requestedAction !== req.title) {
    card.appendChild(el("p", "lc-small-print record-prose", `Action: ${req.requestedAction}`))
  }
  if (req.validation?.evidence) {
    card.appendChild(el("p", "lc-small-print record-prose", `Evidence: ${truncateText(req.validation.evidence, 220)}`))
  }
  return card
}

/** Populate the shared detail drawer with a loaded session timeline (`GET /api/sessions/:sessionId`). */
export function renderSessionTimelineDrawer(
  headBadges: HTMLElement,
  titleEl: HTMLElement,
  bodyEl: HTMLElement,
  data: SessionTimelineResponse,
  highlightRequestId: string | undefined,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
  onResumeSession?: (sessionId: string, ide?: string) => void,
  onFocusSession?: (sessionId: string, ide?: string) => void,
): void {
  headBadges.replaceChildren()
  const liveBadge = formatLocalLiveBadge(data.localControl)
  if (liveBadge) headBadges.appendChild(makeMetaChip(liveBadge.label, liveBadge.tone))
  if (data.ide) headBadges.appendChild(makeMetaChip(data.ide, "accent"))
  if (data.repoName) headBadges.appendChild(makeMetaChip(data.repoName))
  const branchLabel = formatConciseBranch(data.branch, data.session)
  if (branchLabel) headBadges.appendChild(makeMetaChip(branchLabel, undefined, "Branch"))
  headBadges.appendChild(makeSessionBadge(cockpits, data.session))

  const shortSes = data.session.length > 14 ? data.session.slice(0, 12) : data.session
  titleEl.textContent = data.repoName ? `${data.repoName} · ${shortSes}` : `Session ${shortSes}`
  titleEl.title = data.session
  bodyEl.replaceChildren()

  const primaryAction = primarySessionAction(data.ide, data.localControl)
  if (primaryAction?.kind === "focus" && onFocusSession) {
    const actionRow = el("div", "chip-row drawer-actions-row")
    const focusBtn = el("button", "lc-button lc-button-small lc-button-primary", primaryAction.label)
    focusBtn.type = "button"
    focusBtn.dataset.action = "live-focus-session"
    focusBtn.addEventListener("click", () => onFocusSession(data.session, data.ide))
    actionRow.appendChild(focusBtn)
    bodyEl.appendChild(actionRow)
  } else if (onResumeSession && (!data.localControl?.running || data.ide !== "claude-code")) {
    const actionRow = el("div", "chip-row drawer-actions-row")
    const resumeBtn = el(
      "button",
      "lc-button lc-button-small lc-button-primary",
      data.ide ? `Resume in ${data.ide}` : "Resume in IDE",
    )
    resumeBtn.type = "button"
    resumeBtn.addEventListener("click", () => onResumeSession(data.session, data.ide))
    actionRow.appendChild(resumeBtn)
    bodyEl.appendChild(actionRow)
  }

  const summarySec = makeSection("Session Overview")
  const summaryRow = el("div", "chip-row")
  summaryRow.appendChild(makeMetaChip(String(data.counts.messages), undefined, "Turns"))
  summaryRow.appendChild(makeMetaChip(String(data.counts.openRequests), data.counts.openRequests > 0 ? "warn" : "good", "Open"))
  summaryRow.appendChild(makeMetaChip(String(data.counts.decidedRequests), "good", "Decided"))
  summaryRow.appendChild(makeMetaChip(String(data.counts.touchedPaths), undefined, "Files"))
  summarySec.appendChild(summaryRow)

  const techFold = el("details", "lc-disclosure")
  techFold.appendChild(el("summary", "", "Session details"))
  const techBody = el("div", "lc-disclosure-body")
  const techDl = el("dl", "lc-fact-list")
  techDl.appendChild(el("dt", "", "Session ID"))
  techDl.appendChild(el("dd", "lc-mono", data.session))
  if (data.branch) {
    techDl.appendChild(el("dt", "", "Branch"))
    techDl.appendChild(el("dd", "lc-mono", data.branch))
  }
  if (data.repo) {
    techDl.appendChild(el("dt", "", "Checkout"))
    techDl.appendChild(el("dd", "lc-mono", data.repo))
  }
  techBody.appendChild(techDl)
  techFold.appendChild(techBody)
  summarySec.appendChild(techFold)
  bodyEl.appendChild(summarySec)

  if (data.touchedPaths.length > 0) {
    const fold = el("details", "lc-fold-card")
    fold.appendChild(el("summary", "", `Touched files (${data.counts.touchedPaths})`))
    const foldBody = el("div", "lc-fold-card-body")
    const pre = el("pre", "lc-text-well is-wrapped lc-mono")
    pre.textContent = data.touchedPaths.join("\n")
    foldBody.appendChild(pre)
    fold.appendChild(foldBody)
    bodyEl.appendChild(fold)
  }

  const turnsSec = makeSection(`Conversation Turns (${data.messages.length})`)
  const nowMs = Date.now()
  const turnsOrdered = [...data.messages].reverse()

  for (const turn of turnsOrdered) {
    const turnCard = el("article", "lc-card is-compact")
    const head = el("div", "drawer-section-head")
    const left = el("div", "chip-row")
    if (turn.index !== undefined) left.appendChild(makeMetaChip(`#${turn.index}`, "open", "Turn"))
    left.appendChild(makeMetaChip(turn.state, turn.state === "accepted" || turn.state === "complete" ? "good" : "warn"))
    if (turn.chatOnly) left.appendChild(makeMetaChip("chat-only", "other"))
    head.appendChild(left)
    const timeEl = el("span", "lc-small-print", formatRelativeTime(turn.receivedAt, nowMs))
    timeEl.title = `Received ${formatTimestamp(turn.receivedAt)} · Updated ${formatTimestamp(turn.updatedAt)}`
    head.appendChild(timeEl)
    turnCard.appendChild(head)

    if (turn.prompt.trim()) {
      const promptText = turn.prompt.trim()
      const xmlNotif = parseXmlTaskNotification(promptText)
      if (xmlNotif) {
        const fold = el("details", "lc-disclosure")
        fold.appendChild(el("summary", "", `System notification · ${xmlNotif.label}`))
        const foldBody = el("div", "lc-disclosure-body")
        const pre = el("pre", "lc-text-well is-wrapped lc-mono")
        pre.textContent = promptText
        foldBody.appendChild(pre)
        fold.appendChild(foldBody)
        turnCard.appendChild(fold)
      } else if (promptText.length <= 240) {
        const pre = el("pre", "lc-text-well is-wrapped")
        pre.textContent = promptText
        turnCard.appendChild(pre)
      } else {
        const fold = el("details", "lc-fold-card")
        if (turn.requests.some((r) => r.id === highlightRequestId)) fold.open = true
        fold.appendChild(el("summary", "", truncateText(promptText, 120)))
        const foldBody = el("div", "lc-fold-card-body")
        const pre = el("pre", "lc-text-well is-wrapped")
        pre.textContent = promptText
        foldBody.appendChild(pre)
        fold.appendChild(foldBody)
        turnCard.appendChild(fold)
      }
    }

    if (turn.facts) {
      turnCard.appendChild(el("p", "lc-small-print record-prose", `Facts: ${turn.facts}`))
    }
    if (turn.chatNote) {
      turnCard.appendChild(el("p", "lc-small-print record-prose", `Chat: ${turn.chatNote}`))
    }

    if (turn.requests.length > 0) {
      const reqStack = el("div", "record-card-stack")
      for (const req of turn.requests) {
        reqStack.appendChild(renderRequestCard(req, req.id === highlightRequestId, cockpits, onSelectTask))
      }
      turnCard.appendChild(reqStack)
    }

    turnsSec.appendChild(turnCard)
  }

  bodyEl.appendChild(turnsSec)
}

let sessionLoadSeq = 0

/** Fetch `GET /api/sessions/:sessionId` and render the full session timeline in the shared detail drawer. */
export async function loadSessionIntoDrawer(
  drawer: DetailDrawerController,
  sessionId: string,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
  highlightRequestId?: string,
  onResumeSession?: (sessionId: string, ide?: string) => void,
  onFocusSession?: (sessionId: string, ide?: string) => void,
): Promise<void> {
  const seq = ++sessionLoadSeq
  drawer.openCustom((badges, titleEl, bodyEl) => {
    badges.replaceChildren()
    titleEl.textContent = `Loading session ${sessionId}…`
    bodyEl.setAttribute("aria-busy", "true")
    bodyEl.replaceChildren(makeLoadingState("Loading full session timeline…"))
  }, { preserve: "session" })
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" })
    if (seq !== sessionLoadSeq || !drawer.isOpen()) return
    const payload = (await res.json()) as SessionTimelineResponse & { detail?: string }
    if (!res.ok) {
      drawer.openCustom((badges, titleEl, bodyEl) => {
        badges.replaceChildren()
        bodyEl.removeAttribute("aria-busy")
        titleEl.textContent = "Session unavailable"
        bodyEl.replaceChildren(el("p", "lc-small-print", payload.detail || `HTTP ${res.status}`))
      }, { preserve: "session" })
      return
    }
    drawer.openCustom((badges, titleEl, bodyEl) => {
      bodyEl.removeAttribute("aria-busy")
      renderSessionTimelineDrawer(
        badges,
        titleEl,
        bodyEl,
        payload,
        highlightRequestId,
        cockpits,
        onSelectTask,
        onResumeSession,
        onFocusSession,
      )
    }, { preserve: "session" })
  } catch (err) {
    if (seq !== sessionLoadSeq || !drawer.isOpen()) return
    drawer.openCustom((badges, titleEl, bodyEl) => {
      badges.replaceChildren()
      titleEl.textContent = "Failed to load session"
      bodyEl.replaceChildren(el("p", "lc-small-print", err instanceof Error ? err.message : String(err)))
    }, { preserve: "session" })
  }
}
