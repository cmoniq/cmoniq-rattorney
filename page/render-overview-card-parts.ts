import { el, formatRelativeTime, labelForHoldReason, truncateText } from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import { openHoldsOf } from "./render-decision-context.js"
import type { OverviewNeedsCallbacks } from "./render-overview-needs.js"
import type { LiveRequestItem } from "./render-requests.js"
import { makeSpeechTailSvg, makeStructureIcon } from "./structure-icons.js"
import { deriveTaskVisualState, makeTaskStatePill, stubActionForTask } from "./task-state-presentation.js"
import type { TaskOverviewItem } from "./types.js"

/** True when a task is waiting ONLY on active ongoing predecessor work and needs zero developer action. */
export function isPassiveOngoingBlockedTask(task: TaskOverviewItem): boolean {
  const eff = effectiveStatusOf(task)
  if (eff !== "blocked" && eff !== "waiting") return false
  if (task.veto || task.holdReasons.includes("human-handoff") || task.holdReasons.includes("manual-block")) return false
  const unresolved = (task.predecessors ?? []).filter((p) => p.status !== "resolved")
  return unresolved.length > 0 && unresolved.every((p) => p.effectiveStatus === "ongoing")
}

export function liveKindLabel(req: LiveRequestItem): string {
  const holds = openHoldsOf(req)
  if (holds.length > 0) return `Hold: ${truncateText(holds[0]!.operation, 72)}`
  if (req.awaitingQuestions.length > 0) return `Question: ${truncateText(req.awaitingQuestions[0]!, 72)}`
  if (req.ambiguity) return `Blocked: ${truncateText(req.ambiguity.text, 72)}`
  if (req.phase === "judgement-needed") return "Judgement needed"
  if (req.phase === "unvalidated") return "Unvalidated"
  return "Waiting on you"
}

function blockedReasonSummary(task: TaskOverviewItem): string {
  if (task.veto?.reason) return `Veto: ${truncateText(task.veto.reason, 72)}`
  if (task.veto) return "Developer veto active"
  const unresolved = (task.predecessors ?? []).filter((p) => p.status !== "resolved")
  if (unresolved.length > 0) {
    const stuckFirst = unresolved.find((p) => p.effectiveStatus !== "ongoing") ?? unresolved[0]!
    const prog = stuckFirst.verificationSummary && stuckFirst.verificationSummary.total > 0
      ? ` ${stuckFirst.verificationSummary.passed}/${stuckFirst.verificationSummary.total}`
      : ""
    const extra = unresolved.length > 1 ? ` · +${unresolved.length - 1} more` : ""
    return `Blocked by ${stuckFirst.shortId} (${stuckFirst.effectiveStatus}${prog})${extra}`
  }
  if (task.latestNote?.text) return truncateText(task.latestNote.text, 72)
  const primaryHold = task.holdReasons[0] ? labelForHoldReason(task.holdReasons[0]) : undefined
  return primaryHold ?? "Manually blocked"
}

/** Render one active live request as a Ligne Claire comic speech balloon (`lc-rat-speech`, zero text tag). */
export function renderLiveSpeechNeedCard(
  req: LiveRequestItem,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
  isPrimaryRow = false,
): HTMLDivElement {
  const wrap = el("div", "lc-rat-speech")
  wrap.dataset.attentionKind = "live"
  wrap.dataset.requestId = req.id

  const holds = openHoldsOf(req)
  const isWarn = req.phase === "judgement-needed" && holds.length === 0
  const tone = isWarn ? "warn" : "bad"

  const bubble = el("article", "lc-rat-speech-bubble")
  if (isWarn) bubble.dataset.tone = "warn"

  const body = el("div", "lc-rat-speech-body")
  const titleBtn = el("button", "lc-rat-speech-title overview-item-title", req.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectLiveRequest(req))
  body.appendChild(titleBtn)

  const holdLine = el("div", "lc-rat-speech-hold")
  holdLine.appendChild(makeStructureIcon(holds.length > 0 ? "hold" : "speech"))
  holdLine.appendChild(el("span", "", liveKindLabel(req)))
  body.appendChild(holdLine)
  bubble.appendChild(body)

  const replyBtn = el("button", `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`, "Reply…")
  replyBtn.type = "button"
  replyBtn.dataset.action = "live-respond"
  replyBtn.addEventListener("click", () => callbacks.onSelectLiveRequest(req))
  bubble.appendChild(replyBtn)
  bubble.appendChild(makeSpeechTailSvg())
  wrap.appendChild(bubble)

  const activityIso = req.triage?.lastActivityAt ?? req.updatedAt
  const speaker = el("div", "lc-rat-speech-speaker")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = tone
  speaker.appendChild(dot)
  const speakerText = [req.ide ?? req.repoName ?? "session", formatRelativeTime(activityIso, nowMs)]
    .filter(Boolean)
    .join(" · ")
  speaker.appendChild(el("span", "", speakerText))
  wrap.appendChild(speaker)
  return wrap
}

/** Render one due `human-handoff` task as a perforated cardstock ticket (`lc-rat-ticket`, zero text tag). */
export function renderHumanTaskNeedCard(
  task: TaskOverviewItem,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
  isPrimaryRow = false,
): HTMLElement {
  const visualState = deriveTaskVisualState(task)
  const card = el("article", "lc-rat-ticket")
  card.dataset.attentionKind = "human-handoff"
  card.dataset.taskId = task.id
  card.dataset.taskState = visualState

  const body = el("div", "lc-rat-ticket-body")
  const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", task.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  body.appendChild(titleBtn)

  const meta = el("div", "lc-rat-ticket-meta")
  meta.appendChild(makeTaskStatePill(visualState))
  const checksText =
    task.verificationSummary.total > 0
      ? `${task.verificationSummary.passed}/${task.verificationSummary.total} checks`
      : undefined
  const hostText = task.handoff?.host ? `@ ${task.handoff.host}` : undefined
  const parts = [checksText, hostText ?? task.project, formatRelativeTime(task.updatedAt, nowMs)].filter(
    (p): p is string => Boolean(p),
  )
  meta.appendChild(el("span", "", parts.join(" · ")))
  body.appendChild(meta)
  card.appendChild(body)

  const stub = el("div", "lc-rat-ticket-stub")
  const serial = el("div", "lc-rat-ticket-serial")
  serial.appendChild(el("span", "", task.shortId))
  const stubDot = el("span", "lc-dot")
  stubDot.setAttribute("aria-hidden", "true")
  stubDot.dataset.tone = "bad"
  serial.appendChild(stubDot)
  stub.appendChild(serial)

  const stubAction = stubActionForTask(task)
  const reviewBtn = el("button", `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`, stubAction.label)
  reviewBtn.type = "button"
  reviewBtn.dataset.action = stubAction.action
  reviewBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  stub.appendChild(reviewBtn)
  card.appendChild(stub)
  return card
}

/** Render one actionable blocked/vetoed task as a perforated cardstock ticket (`lc-rat-ticket`). */
export function renderBlockedTaskNeedRow(
  task: TaskOverviewItem,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
  isPrimaryRow = false,
): HTMLElement {
  const visualState = deriveTaskVisualState(task)
  const card = el("article", "lc-rat-ticket")
  card.dataset.attentionKind = "blocked"
  card.dataset.taskId = task.id
  card.dataset.taskState = visualState

  const body = el("div", "lc-rat-ticket-body")
  const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", task.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  body.appendChild(titleBtn)

  const meta = el("div", "lc-rat-ticket-meta")
  meta.appendChild(makeTaskStatePill(visualState))
  meta.appendChild(
    el("span", "", [blockedReasonSummary(task), task.project, formatRelativeTime(task.updatedAt, nowMs)].filter(Boolean).join(" · ")),
  )
  body.appendChild(meta)
  card.appendChild(body)

  const stub = el("div", "lc-rat-ticket-stub")
  const serial = el("div", "lc-rat-ticket-serial")
  serial.appendChild(el("span", "", task.shortId))
  const stubDot = el("span", "lc-dot")
  stubDot.setAttribute("aria-hidden", "true")
  stubDot.dataset.tone = "bad"
  serial.appendChild(stubDot)
  stub.appendChild(serial)

  const stubAction = stubActionForTask(task)
  const detailsBtn = el("button", `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`, stubAction.label)
  detailsBtn.type = "button"
  detailsBtn.dataset.action = stubAction.action
  detailsBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  stub.appendChild(detailsBtn)
  card.appendChild(stub)
  return card
}

function formatPassiveWaitingLine(task: TaskOverviewItem, nowMs: number): string {
  const unresolved = (task.predecessors ?? []).filter((p) => p.status !== "resolved")
  const primary = unresolved[0]
  if (!primary) {
    return [blockedReasonSummary(task), task.shortId, formatRelativeTime(task.updatedAt, nowMs)]
      .filter(Boolean)
      .join(" · ")
  }
  const predTitle = primary.title.trim() ? `"${truncateText(primary.title.trim(), 56)}"` : primary.shortId
  const checks =
    primary.verificationSummary && primary.verificationSummary.total > 0
      ? ` · ${primary.verificationSummary.passed}/${primary.verificationSummary.total} checks`
      : ""
  const extra = unresolved.length > 1 ? ` +${unresolved.length - 1} more` : ""
  return `Waiting for ${predTitle} (running${checks})${extra} · ${task.shortId} · ${formatRelativeTime(task.updatedAt, nowMs)}`
}

/** Render the flat penciled dashed blueprint fold (`lc-rat-passive`) for tasks waiting ONLY on ongoing work. */
export function renderPassiveWaitingFold(
  passiveTasks: readonly TaskOverviewItem[],
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
): HTMLDetailsElement {
  const fold = el("details", "lc-rat-passive overview-passive-fold")
  fold.dataset.overviewPassiveFold = "1"
  fold.dataset.passiveCount = String(passiveTasks.length)
  fold.setAttribute("aria-label", "Tasks waiting on ongoing work — no action needed")
  fold.open = false

  const first = passiveTasks[0]!
  const firstPred = (first.predecessors ?? []).find((p) => p.status !== "resolved")
  const firstPredLabel = firstPred
    ? firstPred.title.trim()
      ? `"${truncateText(firstPred.title.trim(), passiveTasks.length > 1 ? 42 : 52)}"`
      : firstPred.shortId
    : undefined
  const hint = firstPredLabel
    ? passiveTasks.length > 1
      ? `Auto-unblocks when ${firstPredLabel} and ${passiveTasks.length - 1} more finish`
      : `Auto-unblocks when ${firstPredLabel} finishes`
    : "Auto-unblocks when active upstream tasks finish"

  const summary = el("summary", "lc-rat-passive-summary")
  summary.appendChild(makeStructureIcon("chevron"))
  summary.appendChild(el("span", "", "Waiting on ongoing work"))
  summary.appendChild(el("span", "lc-count", String(passiveTasks.length)))
  summary.appendChild(el("span", "lc-small-print", hint))
  fold.appendChild(summary)

  const body = el("div", "lc-rat-passive-body")
  body.appendChild(
    el(
      "p",
      "lc-small-print overview-passive-note",
      "Waiting only on active tasks already running — unblocks automatically when upstream work finishes.",
    ),
  )
  for (const task of passiveTasks) {
    const row = el("div", "lc-rat-passive-row")
    row.dataset.attentionKind = "passive-waiting"
    const titleBtn = el("button", "lc-text-button overview-item-title", task.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
    row.appendChild(titleBtn)
    row.appendChild(el("span", "lc-small-print", formatPassiveWaitingLine(task, nowMs)))
    body.appendChild(row)
  }
  fold.appendChild(body)
  return fold
}
