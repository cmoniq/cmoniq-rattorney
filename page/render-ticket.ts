import {
  el,
  formatCycleDuration,
  formatHandoffAfter,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  makeEffectiveStatusTag,
  makeMetaChip,
  makeReviewPill,
  makeStatusTag,
  makeTelemetryTag,
  truncateText,
} from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskSelectToggle } from "./launch-controls.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import { getSpecialChainSpec } from "./special-chains.js"
import type { EffectiveTaskStatus, TaskOverviewItem } from "./types.js"

export interface TicketExtraPill {
  readonly key: string
  readonly value: string
  readonly tone?: "good" | "bad" | "quiet"
}

export interface RenderTicketOptions {
  readonly selectedTaskId: string
  readonly nowMs: number
  readonly timestampMode?: "updated" | "closed"
  readonly extraPill?: TicketExtraPill
  readonly extraChip?: { readonly label?: string; readonly text: string; readonly tone?: string }
  readonly launcher?: TaskLaunchController
  readonly onSelectTask: (taskId: string) => void
}

function kindForEffectiveStatus(effective: EffectiveTaskStatus, storedStatus: TaskOverviewItem["status"]): string {
  switch (effective) {
    case "blocked":
      return "vis"
    case "ongoing":
      return "srq"
    case "open":
      return "uc"
    case "waiting":
      return "doc"
    case "backlog":
      return "epi"
    case "closed":
      return storedStatus === "resolved" ? "impl" : "doc"
  }
}

function primaryStubPill(
  item: TaskOverviewItem,
  effective: EffectiveTaskStatus,
  nowMs: number,
): HTMLSpanElement {
  if (effective === "closed") {
    const cycle = formatCycleDuration(item.createdAt, item.closedAt)
    if (cycle) return makeReviewPill("Cycle", cycle, item.status === "resolved" ? "good" : "quiet")
    return makeReviewPill("Res", item.resolution ?? item.status, "quiet")
  }
  if (item.veto) return makeReviewPill("Hold", "Vetoed", "bad")
  if (item.claimActive) return makeReviewPill("Lease", "Live", "good")
  if (item.leaseExpired) return makeReviewPill("Lease", "Expired", "quiet")
  if (effective === "blocked") {
    if (item.deadlockedBlockersCount > 0) return makeReviewPill("Block", "Deadlock", "bad")
    if (item.blockedPredecessorsCount > 0) return makeReviewPill("Block", "Upstream", "bad")
    if (item.holdReasons.includes("human-handoff")) {
      if (item.handoff?.host) return makeReviewPill("Host", item.handoff.host, "bad")
      return makeReviewPill("Action", "Human", "bad")
    }
    return makeReviewPill("State", "Blocked", "bad")
  }
  if (effective === "waiting") {
    if (item.holdReasons.includes("handoff-wait")) {
      const countdown = formatHandoffAfter(item.handoff?.after, nowMs)
      return makeReviewPill("Handoff", countdown ? countdown.short : "Scheduled", "quiet")
    }
    if (item.unresolvedBlockersCount > 0) {
      return makeReviewPill("Wait", `${item.unresolvedBlockersCount} dep`, "quiet")
    }
    if (item.holdReasons.includes("quota-window")) {
      return makeReviewPill("Wait", "Quota", "quiet")
    }
    return makeReviewPill("State", "Waiting", "quiet")
  }
  if (effective === "open") {
    if (item.handoff?.to === "agent") return makeReviewPill("Handoff", "Agent", "good")
    return makeReviewPill("Ready", "Now", "good")
  }
  if (effective === "backlog") {
    if (item.wakeUp?.snoozedUntil) return makeReviewPill("Snooze", item.wakeUp.snoozedUntil, "quiet")
    if (item.wakeUp?.after) return makeReviewPill("Wake", item.wakeUp.after, "quiet")
    if (item.wakeUp?.cue) return makeReviewPill("Wake", "Cue", "quiet")
    return makeReviewPill("Queue", "Backlog", "quiet")
  }
  return makeReviewPill("Lease", "Free", "quiet")
}

function checksStubPill(item: TaskOverviewItem): HTMLSpanElement | undefined {
  const { total, passed, failed } = item.verificationSummary
  if (total === 0) return undefined
  if (failed > 0) return makeReviewPill("Checks", `${failed} fail`, "bad")
  return makeReviewPill("Checks", `${passed}/${total}`, passed === total ? "good" : undefined)
}

function attentionTierClass(item: TaskOverviewItem, effective: EffectiveTaskStatus): string {
  if (
    effective === "blocked" ||
    item.holdReasons.includes("human-handoff") ||
    Boolean(item.veto) ||
    item.verificationSummary.failed > 0 ||
    item.latestNote?.kind === "problem"
  ) {
    return "lc-attn-primary"
  }
  if (effective === "ongoing" || effective === "open") return "lc-attn-option"
  return "lc-attn-quiet"
}

const MAX_TIER1_CHIPS = 3

/**
 * Render one task using Reqcoon's canonical multi-ply cardstock ticket (`lc-card-ticket`).
 * Left stripe reflects status kind; body shows ID, project, title, and concise Tier-1 signals;
 * right perforated halftone stub carries Details action, live status telemetry, and review pills.
 */
export function renderTaskTicket(item: TaskOverviewItem, options: RenderTicketOptions): HTMLElement {
  const isSelected = options.selectedTaskId === item.id || options.selectedTaskId === item.shortId
  const isLaunchQueued = options.launcher?.isSelected(item.id) === true
  const specialChain = getSpecialChainSpec(item.chain)
  const effective = effectiveStatusOf(item)
  const isAttention =
    effective === "blocked" ||
    item.verificationSummary.failed > 0 ||
    item.latestNote?.kind === "problem"

  const classes = [
    "lc-card-ticket",
    "ticket-item",
    attentionTierClass(item, effective),
    isSelected || isLaunchQueued ? "is-selected" : "",
    isAttention ? "is-attention" : "",
    item.claimActive ? "is-active" : "",
    effective === "backlog" ? "is-orphan" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const ticket = el("article", classes)
  ticket.dataset.kind = kindForEffectiveStatus(effective, item.status)
  ticket.dataset.taskId = item.id
  ticket.tabIndex = 0
  ticket.setAttribute("role", "button")
  ticket.setAttribute("aria-label", `${item.shortId} ${item.title} (${effective})`)
  if (isSelected) ticket.setAttribute("aria-current", "true")

  ticket.appendChild(el("div", "lc-card-stripe"))

  const body = el("div", "lc-card-body")
  const meta = el("div", "lc-card-meta")
  meta.appendChild(el("span", "", item.shortId))

  const projBadge = el("span", "lc-kind-badge is-quiet", item.project)
  projBadge.dataset.kind = "system"
  meta.appendChild(projBadge)

  const useClosed = options.timestampMode === "closed" && Boolean(item.closedAt)
  const stampIso = useClosed ? item.closedAt! : item.updatedAt
  const stampLabel = useClosed ? "Closed" : "Updated"
  const stamp = el("time", "ticket-time", `${stampLabel} ${formatRelativeTime(stampIso, options.nowMs)}`)
  stamp.dateTime = stampIso
  stamp.title = `${stampLabel} ${formatTimestamp(stampIso)} · Created ${formatTimestamp(item.createdAt)}`
  meta.appendChild(stamp)
  body.appendChild(meta)

  body.appendChild(el("div", "lc-card-prose ticket-title", item.title))

  // Tier-1 disclosure budget (`DESIGN.md` §4): surface at most 3 high-signal chips without
  // duplicating stub handoff labels or cluttering cards with passive commit/notes/focus counts.
  const chips = el("div", "chip-row")
  const pushChip = (chip: HTMLElement): void => {
    if (chips.childElementCount < MAX_TIER1_CHIPS) chips.appendChild(chip)
  }

  if (options.extraChip) {
    pushChip(makeMetaChip(options.extraChip.text, options.extraChip.tone, options.extraChip.label))
  }
  if (item.handoff) {
    const countdown = formatHandoffAfter(item.handoff.after, options.nowMs)
    const suppressCountdown = options.extraChip?.label === "Resume"
    const parts: string[] = []
    if (item.handoff.host) parts.push(`@ ${item.handoff.host}`)
    if (countdown && !suppressCountdown) parts.push(countdown.short)
    if (parts.length > 0) {
      const chip = makeMetaChip(
        parts.join(" · "),
        item.handoff.to === "human" ? "bad" : countdown?.due === false ? "open" : "warn",
        item.handoff.host ? "Host" : "Resume",
      )
      if (countdown) chip.title = countdown.full
      pushChip(chip)
    }
  }
  if (item.veto) {
    pushChip(makeMetaChip(item.veto.reason ? truncateText(item.veto.reason, 48) : "Developer hold", "bad", "Vetoed"))
  }
  if (item.leaseExpired) {
    pushChip(makeMetaChip("reclaimable", "warn", "Lease expired"))
  }
  if (item.deadlockedBlockersCount > 0) {
    pushChip(makeMetaChip(`${item.deadlockedBlockersCount} deadlocked`, "bad", "Blocked by"))
  } else if (item.blockedPredecessorsCount > 0) {
    pushChip(makeMetaChip(`${item.blockedPredecessorsCount} upstream blocked`, "bad", "Blocked by"))
  } else if (item.unresolvedBlockersCount > 0) {
    pushChip(makeMetaChip(`${item.unresolvedBlockersCount} waiting`, "open", "After"))
  }
  if (item.batch) {
    const batchLabel = `${item.batch.model} · ${formatPercent(item.batch.roomEstimate)}`
    pushChip(makeMetaChip(batchLabel, item.batch.readyNow ? "good" : "warn", "Batch"))
  }
  if (item.delivery) {
    const stageText = item.delivery.host ? `${item.delivery.next} @ ${item.delivery.host}` : item.delivery.next
    pushChip(makeMetaChip(stageText, "accent", "Stage"))
  }
  if (item.chain) {
    if (specialChain) {
      pushChip(makeMetaChip(specialChain.badge, specialChain.tone, "Queue"))
    } else {
      pushChip(makeMetaChip(item.chain, item.isAuditPlan ? "other" : undefined, "Chain"))
    }
  }
  if (item.wakeUp) {
    const wakeText = item.wakeUp.snoozedUntil
      ? `snoozed ${item.wakeUp.snoozedUntil}`
      : item.wakeUp.after
        ? `after ${item.wakeUp.after}`
        : "cue"
    pushChip(makeMetaChip(wakeText, "other", "Wake"))
  }
  for (const tag of item.tags.slice(0, 2)) {
    pushChip(makeMetaChip(tag, undefined, "Tag"))
  }
  if (chips.childElementCount > 0) body.appendChild(chips)

  const linksRow = renderTaskLinkChipsRow(item.links, {
    maxInline: 3,
    stopPropagation: true,
    onShowMore: () => options.onSelectTask(item.id),
  })
  if (linksRow) body.appendChild(linksRow)

  if (item.handoff) {
    body.appendChild(el("p", "lc-small-print ticket-note", truncateText(item.handoff.summary, 140)))
  } else if (item.latestNote) {
    const prefix = item.latestNote.kind ? `[${item.latestNote.kind}] ` : ""
    body.appendChild(el("p", "lc-small-print ticket-note", `${prefix}${truncateText(item.latestNote.text)}`))
  }
  if (options.launcher && effective !== "closed") {
    const selectRow = renderTaskSelectToggle(item, options.launcher, "card")
    if (selectRow) body.appendChild(selectRow)
  }
  ticket.appendChild(body)

  const stub = el("div", "lc-card-stub")
  const topNotch = el("span", "lc-stub-notch top")
  topNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(topNotch)

  const openBtn = el("button", "lc-button lc-button-small ticket-open-btn", "Details")
  openBtn.type = "button"
  openBtn.setAttribute("aria-label", `Open details for ${item.shortId} ${item.title}`)
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    options.onSelectTask(item.id)
  })
  stub.appendChild(openBtn)

  const isHumanHandoff = effective === "blocked" && item.holdReasons.includes("human-handoff")
  stub.appendChild(
    effective === "closed"
      ? makeStatusTag(item.status)
      : isHumanHandoff
        ? makeTelemetryTag("needs human", "st-drifted")
        : makeEffectiveStatusTag(effective),
  )
  stub.appendChild(primaryStubPill(item, effective, options.nowMs))

  const checksPill = checksStubPill(item)
  if (checksPill) stub.appendChild(checksPill)

  if (options.extraPill) {
    stub.appendChild(makeReviewPill(options.extraPill.key, options.extraPill.value, options.extraPill.tone))
  }

  const botNotch = el("span", "lc-stub-notch bot")
  botNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(botNotch)
  ticket.appendChild(stub)

  ticket.addEventListener("click", () => options.onSelectTask(item.id))
  ticket.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      options.onSelectTask(item.id)
    }
  })

  return ticket
}
