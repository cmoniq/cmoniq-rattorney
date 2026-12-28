import { makeRequirementBadge, makeSessionBadge } from "./cockpit-urls.js"
import type { DetailDrawerController } from "./drawer-controller.js"
import { el, formatRelativeTime, formatTimestamp, makeLoadingState, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import type { LiveRequestPhase } from "./render-request-ticket.js"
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
  head.appendChild(el("span", "lc-mono lc-small-print", req.id.slice(-14)))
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
): void {
  headBadges.replaceChildren()
  headBadges.appendChild(makeSessionBadge(cockpits, data.session))
  if (data.ide) headBadges.appendChild(makeMetaChip(data.ide, "accent", "IDE"))
  if (data.repoName) headBadges.appendChild(makeMetaChip(data.repoName, undefined, "Repo"))
  if (data.branch) headBadges.appendChild(makeMetaChip(data.branch, undefined, "Branch"))

  titleEl.textContent = `Session ${data.session}`
  bodyEl.replaceChildren()

  const summarySec = makeSection("Session Overview")
  const summaryRow = el("div", "chip-row")
  if (onResumeSession) {
    const resumeBtn = el("button", "lc-button lc-button-small", data.ide ? `Resume in ${data.ide}` : "Resume in IDE")
    resumeBtn.type = "button"
    resumeBtn.addEventListener("click", () => onResumeSession(data.session, data.ide))
    summaryRow.appendChild(resumeBtn)
  }
  summaryRow.appendChild(makeMetaChip(String(data.counts.messages), undefined, "Turns"))
  summaryRow.appendChild(makeMetaChip(String(data.counts.openRequests), data.counts.openRequests > 0 ? "warn" : "good", "Open req"))
  summaryRow.appendChild(makeMetaChip(String(data.counts.decidedRequests), "good", "Decided"))
  summaryRow.appendChild(makeMetaChip(String(data.counts.touchedPaths), undefined, "Files"))
  summarySec.appendChild(summaryRow)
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
      if (promptText.length <= 240) {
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

/** Invoke CSRF-protected `POST /api/launch/session` to attach/resume a session in a terminal IDE. */
export async function resumeSessionInIdeClient(
  sessionId: string,
  ide: string | undefined,
  showToast: (message: string, tone?: "good" | "bad" | "accent") => void,
): Promise<void> {
  const csrfToken = document.querySelector<HTMLMetaElement>('meta[name="rattorney-csrf"]')?.content?.trim() ?? ""
  if (!csrfToken) {
    showToast("Missing launch CSRF token — reload the page and try again.", "bad")
    return
  }
  try {
    const res = await fetch("/api/launch/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify(ide ? { sessionId, ide } : { sessionId }),
    })
    const payload = (await res.json()) as {
      ok?: boolean
      label?: string
      terminal?: string
      detail?: string
      recovery?: string
    }
    if (!res.ok || !payload.ok) {
      const msg = [payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — ")
      showToast(`Could not resume session: ${msg}`, "bad")
      return
    }
    showToast(`Resumed ${sessionId.slice(0, 14)} in ${payload.label ?? ide ?? "IDE"} (${payload.terminal ?? "terminal"})`, "good")
  } catch (err) {
    showToast(`Could not resume session: ${err instanceof Error ? err.message : String(err)}`, "bad")
  }
}
