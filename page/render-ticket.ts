import {
  el,
  formatCycleDuration,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  makeMetaChip,
  makeStatusTag,
} from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import { renderIdeLaunchRow, type TaskLaunchController } from "./ide-launch.js"
import { getSpecialChainSpec } from "./special-chains.js"
import type { TaskOverviewItem, TaskStatus } from "./types.js"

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

function kindForStatus(status: TaskStatus): string {
  switch (status) {
    case "blocked":
      return "vis"
    case "ongoing":
      return "srq"
    case "open":
      return "uc"
    case "backlog":
      return "epi"
    case "resolved":
      return "impl"
    case "declined":
    case "dropped":
    case "superseded":
      return "doc"
  }
}

function makeReviewPill(key: string, value: string, tone?: "good" | "bad" | "quiet"): HTMLSpanElement {
  const cls = tone ? `lc-review-pill rp-${tone}` : "lc-review-pill"
  const pill = el("span", cls)
  pill.appendChild(el("span", "rp-key", key))
  pill.appendChild(el("span", "", value))
  return pill
}

function primaryStubPill(item: TaskOverviewItem, isDeferred: boolean): HTMLSpanElement {
  if (isTerminalTaskStatus(item.status)) {
    const cycle = formatCycleDuration(item.createdAt, item.closedAt)
    if (cycle) return makeReviewPill("Cycle", cycle, item.status === "resolved" ? "good" : "quiet")
    return makeReviewPill("Res", item.resolution ?? item.status, "quiet")
  }
  if (item.claimActive) return makeReviewPill("Lease", "Live", "good")
  if (isDeferred && (item.status === "blocked" || item.status === "backlog")) {
    return makeReviewPill("Queue", "Parked", "quiet")
  }
  if (item.status === "blocked") return makeReviewPill("State", "Blocked", "bad")
  if (item.isReady) return makeReviewPill("Ready", "Now", "good")
  if (item.unresolvedBlockersCount > 0) {
    return makeReviewPill("Wait", `${item.unresolvedBlockersCount} blk`, "bad")
  }
  if (item.status === "backlog") return makeReviewPill("Queue", "Backlog", "quiet")
  return makeReviewPill("Lease", "Free", "quiet")
}

function checksStubPill(item: TaskOverviewItem): HTMLSpanElement | undefined {
  const { total, passed, failed } = item.verificationSummary
  if (total === 0) return undefined
  if (failed > 0) return makeReviewPill("Checks", `${failed} fail`, "bad")
  return makeReviewPill("Checks", `${passed}/${total}`, passed === total ? "good" : undefined)
}

function truncateNote(text: string, maxChars = 110): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  if (oneLine.length <= maxChars) return oneLine
  return `${oneLine.slice(0, maxChars - 1)}…`
}

/**
 * Render one task using Reqcoon's canonical multi-ply cardstock ticket (`lc-card-ticket`).
 * Left stripe reflects status kind; body shows ID, project, title, and metadata; right
 * perforated halftone stub carries Details action, live status telemetry, and review pills.
 */
export function renderTaskTicket(item: TaskOverviewItem, options: RenderTicketOptions): HTMLElement {
  const isSelected = options.selectedTaskId === item.id || options.selectedTaskId === item.shortId
  const specialChain = getSpecialChainSpec(item.chain)
  const isAttention =
    (item.status === "blocked" && specialChain?.id !== "deferred") ||
    item.verificationSummary.failed > 0 ||
    item.latestNote?.kind === "problem"

  const classes = [
    "lc-card-ticket",
    "ticket-item",
    isSelected ? "is-selected" : "",
    isAttention ? "is-attention" : "",
    item.claimActive ? "is-active" : "",
    item.status === "backlog" ? "is-orphan" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const ticket = el("article", classes)
  ticket.dataset.kind = specialChain?.id === "deferred" && item.status === "blocked" ? "doc" : kindForStatus(item.status)
  ticket.dataset.taskId = item.id
  ticket.tabIndex = 0
  ticket.setAttribute("role", "button")
  ticket.setAttribute("aria-label", `${item.shortId} ${item.title} (${item.status})`)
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

  const chips = el("div", "chip-row")
  if (options.extraChip) {
    chips.appendChild(makeMetaChip(options.extraChip.text, options.extraChip.tone, options.extraChip.label))
  }
  if (item.chain) {
    if (specialChain) {
      chips.appendChild(makeMetaChip(specialChain.badge, specialChain.tone, "Queue"))
    } else {
      chips.appendChild(makeMetaChip(item.chain, item.isAuditPlan ? "other" : undefined, "Chain"))
    }
  }
  if (item.batch) {
    const batchLabel = `${item.batch.model} · ${formatPercent(item.batch.roomEstimate)}`
    chips.appendChild(makeMetaChip(batchLabel, item.batch.readyNow ? "good" : "warn", "Batch"))
  }
  if (item.delivery) chips.appendChild(makeMetaChip(item.delivery.next, "accent", "Stage"))
  if (item.taskFocusSummary) {
    const f = item.taskFocusSummary
    const label = f.activeStep ? `step ${f.activeStep}/${f.total}` : `${f.completed + f.skipped}/${f.total}`
    chips.appendChild(makeMetaChip(label, undefined, "Focus"))
  }
  if (item.unresolvedBlockersCount > 0) {
    chips.appendChild(makeMetaChip(`${item.unresolvedBlockersCount} waiting`, "bad", "Blocked by"))
  }
  if (item.blocksCount > 0) {
    chips.appendChild(makeMetaChip(String(item.blocksCount), "open", "Blocks"))
  }
  if (item.notesCount > 0) {
    const tone =
      item.latestNote?.kind === "problem" ? "bad" : item.latestNote?.kind === "handoff" ? "warn" : undefined
    chips.appendChild(makeMetaChip(String(item.notesCount), tone, "Notes"))
  }
  if (item.commitsCount > 0) {
    chips.appendChild(makeMetaChip(String(item.commitsCount), undefined, "Commits"))
  }
  if (chips.childElementCount > 0) body.appendChild(chips)

  if (item.latestNote) {
    const prefix = item.latestNote.kind ? `[${item.latestNote.kind}] ` : ""
    body.appendChild(el("p", "lc-small-print ticket-note", `${prefix}${truncateNote(item.latestNote.text)}`))
  }
  if (options.launcher && !isTerminalTaskStatus(item.status)) {
    const launchRow = renderIdeLaunchRow(item.id, item.shortId, options.launcher, "compact")
    if (launchRow) body.appendChild(launchRow)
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

  stub.appendChild(makeStatusTag(item.status))
  stub.appendChild(primaryStubPill(item, specialChain?.id === "deferred"))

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
