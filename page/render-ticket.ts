import {
  el,
  formatCycleDuration,
  formatHandoffAfter,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  makeMetaChip,
  makeReviewPill,
  truncateText,
} from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskSelectToggle } from "./launch-controls.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import { getSpecialChainSpec } from "./special-chains.js"
import {
  deriveTaskVisualState,
  makeTaskStatePill,
  makeTaskybaraRunnerBadge,
  resolveOngoingExecution,
  stubActionForTask,
  type OngoingExecutionLookup,
} from "./task-state-presentation.js"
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
  readonly hideChainChip?: boolean
  readonly launcher?: TaskLaunchController
  readonly executionContext?: OngoingExecutionLookup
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
  extraChipLabel?: string,
): HTMLSpanElement | undefined {
  if (effective === "closed") {
    const cycle = formatCycleDuration(item.createdAt, item.closedAt)
    if (cycle) return makeReviewPill("Cycle", cycle, item.status === "resolved" ? "good" : "quiet")
    return makeReviewPill("Res", item.resolution ?? item.status, "quiet")
  }
  if (item.veto) return makeReviewPill("Hold", "Vetoed", "bad")
  if (item.claimActive) return makeReviewPill("Lease", "Live", "quiet")
  if (item.leaseExpired) return makeReviewPill("Lease", "Expired", "quiet")
  if (effective === "blocked") {
    if (item.deadlockedBlockersCount > 0) return makeReviewPill("Block", "Deadlock", "bad")
    if (item.blockedPredecessorsCount > 0) return makeReviewPill("Block", "Upstream", "bad")
    return undefined
  }
  if (effective === "waiting") {
    if (item.holdReasons.includes("handoff-wait") && extraChipLabel !== "Resume") {
      const countdown = formatHandoffAfter(item.handoff?.after, nowMs)
      return makeReviewPill("Resume", countdown ? countdown.short : "Scheduled", "quiet")
    }
    if (item.holdReasons.includes("quota-window")) {
      return makeReviewPill("Wait", "Quota", "quiet")
    }
    return undefined
  }
  if (effective === "open") {
    if (item.handoff?.to === "agent") return makeReviewPill("Handoff", "Agent", "quiet")
    return undefined
  }
  if (effective === "backlog") {
    if (item.wakeUp?.snoozedUntil) return makeReviewPill("Snooze", item.wakeUp.snoozedUntil, "quiet")
    if (item.wakeUp?.after) return makeReviewPill("Wake", item.wakeUp.after, "quiet")
    if (item.wakeUp?.cue) return makeReviewPill("Wake", "Cue", "quiet")
    return undefined
  }
  return undefined
}

function unresolvedPredecessorSummary(item: TaskOverviewItem): string | undefined {
  const unresolved = (item.predecessors ?? []).filter((p) => p.status !== "resolved")
  if (unresolved.length === 0) return undefined
  const first = unresolved[0]!
  const label = first.title.trim() ? `"${truncateText(first.title.trim(), 52)}"` : first.shortId
  const state = first.effectiveStatus === "ongoing" ? "running" : first.effectiveStatus ?? first.status
  const checks =
    first.verificationSummary && first.verificationSummary.total > 0
      ? ` · ${first.verificationSummary.passed}/${first.verificationSummary.total} checks`
      : ""
  const extra = unresolved.length > 1 ? ` +${unresolved.length - 1} more` : ""
  return `Waiting for ${label} (${state}${checks})${extra}`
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

const MAX_TIER1_CHIPS = 2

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
  const visualState = deriveTaskVisualState(item)
  const isAttention =
    effective === "blocked" ||
    item.verificationSummary.failed > 0 ||
    item.latestNote?.kind === "problem"

  const classes = [
    "lc-card-ticket",
    "lc-rat-task-card",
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
  ticket.dataset.taskState = visualState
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

  // Tier-1 disclosure budget (`DESIGN.md` §4): surface concise high-signal chips; when ongoing,
  // prioritize machine (`Host`), `Model`, and `taskybara` execution provenance.
  const chips = el("div", "chip-row")
  const ongoingExec = effective === "ongoing" ? resolveOngoingExecution(item, options.executionContext) : undefined
  const chipCap = ongoingExec ? 3 : MAX_TIER1_CHIPS
  const pushChip = (chip: HTMLElement): void => {
    if (chips.childElementCount < chipCap) chips.appendChild(chip)
  }

  if (ongoingExec) {
    if (ongoingExec.isTaskybara) chips.appendChild(makeTaskybaraRunnerBadge())
    if (ongoingExec.host) pushChip(makeMetaChip(`@ ${ongoingExec.host}`, "accent", "Host"))
    if (ongoingExec.model) pushChip(makeMetaChip(ongoingExec.model, undefined, "Model"))
  }

  if (options.extraChip) {
    pushChip(makeMetaChip(options.extraChip.text, options.extraChip.tone, options.extraChip.label))
  }
  if (item.handoff && !ongoingExec) {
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
  const predSummary = unresolvedPredecessorSummary(item)
  if (item.deadlockedBlockersCount > 0) {
    pushChip(makeMetaChip(`${item.deadlockedBlockersCount} deadlocked`, "bad", "Blocked by"))
  } else if (item.blockedPredecessorsCount > 0) {
    pushChip(makeMetaChip(`${item.blockedPredecessorsCount} upstream blocked`, "bad", "Blocked by"))
  } else if (item.unresolvedBlockersCount > 0 && !predSummary) {
    pushChip(makeMetaChip(`${item.unresolvedBlockersCount} waiting`, undefined, "After"))
  }
  if (item.batch && !ongoingExec?.model) {
    const batchLabel = `${item.batch.model} · ${formatPercent(item.batch.roomEstimate)}`
    pushChip(makeMetaChip(batchLabel, undefined, "Batch"))
  }
  if (item.delivery) {
    const stageText = item.delivery.host ? `${item.delivery.next} @ ${item.delivery.host}` : item.delivery.next
    pushChip(makeMetaChip(stageText, undefined, "Stage"))
  }
  if (item.chain && !options.hideChainChip) {
    if (specialChain) {
      pushChip(makeMetaChip(specialChain.badge, undefined, "Queue"))
    } else {
      pushChip(makeMetaChip(item.chain, undefined, "Chain"))
    }
  }
  if (item.wakeUp) {
    const wakeText = item.wakeUp.snoozedUntil
      ? `snoozed ${item.wakeUp.snoozedUntil}`
      : item.wakeUp.after
        ? `after ${item.wakeUp.after}`
        : "cue"
    pushChip(makeMetaChip(wakeText, undefined, "Wake"))
  }
  for (const tag of item.tags.slice(0, 2)) {
    pushChip(makeMetaChip(tag, undefined, "Tag"))
  }
  if (chips.childElementCount > 0) body.appendChild(chips)

  const linksRow = renderTaskLinkChipsRow(item.links, {
    maxInline: 2,
    stopPropagation: true,
    onShowMore: () => options.onSelectTask(item.id),
  })
  if (linksRow) body.appendChild(linksRow)

  if (predSummary) {
    body.appendChild(el("p", "lc-small-print ticket-note", predSummary))
  } else if (item.handoff) {
    body.appendChild(el("p", "lc-small-print ticket-note", truncateText(item.handoff.summary, 140)))
  } else if (item.latestNote) {
    const prefix = item.latestNote.kind ? `[${item.latestNote.kind}] ` : ""
    body.appendChild(el("p", "lc-small-print ticket-note", `${prefix}${truncateText(item.latestNote.text)}`))
  }
  const selectRow =
    options.launcher && effective !== "closed" ? renderTaskSelectToggle(item, options.launcher, "card") : undefined
  if (ongoingExec?.liveSessionId && options.executionContext?.onOpenSession) {
    const actionRow = selectRow ?? el("div", "ticket-launch-row")
    const sessionId = ongoingExec.liveSessionId
    const openSesBtn = el("button", "lc-button lc-button-small", "Open session")
    openSesBtn.type = "button"
    openSesBtn.dataset.action = "card-open-session"
    openSesBtn.addEventListener("click", (event) => {
      event.stopPropagation()
      options.executionContext?.onOpenSession?.(sessionId)
    })
    actionRow.appendChild(openSesBtn)
    body.appendChild(actionRow)
  } else if (selectRow) {
    body.appendChild(selectRow)
  }
  ticket.appendChild(body)

  const stub = el("div", "lc-card-stub")
  const topNotch = el("span", "lc-stub-notch top")
  topNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(topNotch)

  const stubAction = stubActionForTask(item)
  const openBtn = el("button", "lc-button lc-button-small ticket-open-btn", stubAction.label)
  openBtn.type = "button"
  openBtn.dataset.action = stubAction.action
  openBtn.setAttribute("aria-label", `${stubAction.label} for ${item.shortId} ${item.title}`)
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    options.onSelectTask(item.id)
  })
  stub.appendChild(openBtn)

  stub.appendChild(makeTaskStatePill(visualState))
  const primaryPill = primaryStubPill(item, effective, options.nowMs, options.extraChip?.label)
  if (primaryPill) stub.appendChild(primaryPill)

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
