import { el, formatRelativeTime, formatTimestamp, truncateText } from "./element.js"
import { appendLiveRequestContextChips, openHoldsOf } from "./render-decision-context.js"
import { liveKindLabel } from "./render-overview-card-parts.js"
import {
  formatCompactRequestId,
  primarySessionAction,
  type LiveRequestItem,
} from "./render-request-ticket.js"
import { makeSpeechTailSvg, makeStructureIcon } from "./structure-icons.js"
import type { SiblingCockpits, TaskOverviewItem } from "./types.js"

/**
 * Render one active live request on the `Live` workspace as the same Ligne Claire comic speech
 * balloon (`lc-rat-speech`) used on `Overview` — single disclosure path via `Reply…` / title click
 * opening the Request Detail Drawer (zero nested `.lc-explain-box` boxes or competing accordions).
 */
export function renderLiveAttentionCard(
  req: LiveRequestItem,
  nowMs: number,
  _cockpits: SiblingCockpits,
  callbacks: {
    readonly onSelectRequest: (req: LiveRequestItem) => void
    readonly onLoadSession: (sessionId: string, highlightRequestId?: string) => void
    readonly onFocusSession?: (sessionId: string, ide?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
  },
  claimedTasks: readonly TaskOverviewItem[] = [],
  isPrimary = true,
): HTMLElement {
  const openHolds = openHoldsOf(req)
  const isWarn = req.phase === "judgement-needed" && openHolds.length === 0
  const tone = isWarn ? "warn" : "bad"

  const wrap = el("div", "lc-rat-speech")
  wrap.dataset.requestId = req.id
  wrap.dataset.tone = tone

  const bubble = el("article", "lc-rat-speech-bubble")
  if (isWarn) bubble.dataset.tone = "warn"

  const body = el("div", "lc-rat-speech-body")
  const titleBtn = el("button", "lc-rat-speech-title live-spotlight-title", req.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectRequest(req))
  body.appendChild(titleBtn)

  const holdLine = el("div", "lc-rat-speech-hold")
  if (openHolds.length > 0) holdLine.dataset.spotlightHold = req.id
  holdLine.appendChild(makeStructureIcon(openHolds.length > 0 ? "hold" : "speech"))
  holdLine.appendChild(el("span", "", liveKindLabel(req)))
  body.appendChild(holdLine)

  const detailText =
    openHolds.length > 0 && req.awaitingQuestions.length > 0
      ? truncateText(req.awaitingQuestions[0]!, 180)
      : req.awaitingQuestions.length > 1
        ? `+${req.awaitingQuestions.length - 1} more question${req.awaitingQuestions.length > 2 ? "s" : ""}`
        : req.validation?.evidence
          ? truncateText(req.validation.evidence, 180)
          : openHolds.length === 0 && req.awaitingQuestions.length === 0 && !req.ambiguity && req.requestedAction && req.requestedAction !== req.title
            ? truncateText(req.requestedAction, 160)
            : undefined
  if (detailText) {
    body.appendChild(el("p", "lc-rat-speech-note", detailText))
  }
  bubble.appendChild(body)

  const actions = el("div", "lc-rat-activity-actions live-spotlight-actions")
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

  const replyBtn = el("button", `lc-button lc-button-small${isPrimary ? " lc-button-accent" : ""}`, "Reply…")
  replyBtn.type = "button"
  replyBtn.dataset.action = "live-respond"
  replyBtn.addEventListener("click", () => callbacks.onSelectRequest(req))
  actions.appendChild(replyBtn)
  bubble.appendChild(actions)
  bubble.appendChild(makeSpeechTailSvg())
  wrap.appendChild(bubble)

  const activityIso = req.triage?.lastActivityAt ?? req.updatedAt
  const speaker = el("div", "lc-rat-speech-speaker")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = tone
  speaker.appendChild(dot)

  const metaParts = [
    req.ide ?? "session",
    req.repoName,
    formatCompactRequestId(req.id),
    req.pathsCount > 0 ? `${req.pathsCount} file${req.pathsCount === 1 ? "" : "s"}` : undefined,
  ].filter((p): p is string => Boolean(p))
  speaker.appendChild(el("span", "", metaParts.join(" · ")))

  const age = el("time", "", formatRelativeTime(activityIso, nowMs))
  age.dateTime = activityIso
  age.title = `Started ${formatTimestamp(req.receivedAt)} · Last activity ${formatTimestamp(activityIso)}`
  speaker.appendChild(el("span", "", "·"))
  speaker.appendChild(age)

  const firstTask = claimedTasks[0]
  if (firstTask) {
    const taskBtn = el("button", "lc-text-button lc-mono", firstTask.shortId)
    taskBtn.type = "button"
    taskBtn.title = `Claimed ongoing task: ${firstTask.shortId} · ${firstTask.title}`
    taskBtn.addEventListener("click", () => callbacks.onSelectTask(firstTask.id))
    speaker.appendChild(el("span", "", "·"))
    speaker.appendChild(taskBtn)
  } else if (req.taskId && req.taskShortId) {
    const taskBtn = el("button", "lc-text-button lc-mono", req.taskShortId)
    taskBtn.type = "button"
    taskBtn.addEventListener("click", () => callbacks.onSelectTask(req.taskId!))
    speaker.appendChild(el("span", "", "·"))
    speaker.appendChild(taskBtn)
  }

  const timelineBtn = el("button", "lc-text-button", "Timeline")
  timelineBtn.type = "button"
  timelineBtn.addEventListener("click", () => callbacks.onLoadSession(req.session, req.id))
  speaker.appendChild(el("span", "", "·"))
  speaker.appendChild(timelineBtn)

  appendLiveRequestContextChips(speaker, req, 4)
  wrap.appendChild(speaker)

  return wrap
}
