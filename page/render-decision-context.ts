import {
  el,
  formatRelativeTime,
  formatTimestamp,
  makeMetaChip,
  truncateText,
} from "./element.js"
import { formatConflictComparisonLine, type ParkedConflictSummary } from "./render-conflict-drawer.js"
import {
  formatLocalLiveBadge,
  type LiveRequestHold,
  type LiveRequestItem,
  type LiveRequestTriageSummary,
} from "./render-request-ticket.js"
import { appendNoReplyDefaultChip, appendRequestStaleSignalChips } from "./triage-badges.js"
import type { TaskOverviewItem, TaskRef, TaskVerificationSummary } from "./types.js"

const MAX_INLINE_PREDECESSORS = 3
const MAX_INLINE_CHECKS = 2

/** Append compact remote-vs-local cues and comparison line for a parked sync conflict (`SRQ-RAT-212`, `SRQ-RAT-214`). */
export function appendConflictDecisionContext(
  metaRow: HTMLElement,
  bodyHost: HTMLElement,
  conflict: ParkedConflictSummary,
  nowMs: number,
): void {
  const diff = conflict.diff
  if (diff?.remoteClosed) {
    const chip = makeMetaChip(`Board closed (${diff.remote?.status ?? "closed"})`, "accent")
    chip.dataset.conflictCue = "remote-closed"
    if (diff.remote?.closedAt) chip.title = `Remote closed ${formatTimestamp(diff.remote.closedAt)}`
    metaRow.appendChild(chip)
  }
  if (diff?.metadataOnlyLocal) {
    const label = diff.summaryText.includes("only") ? diff.summaryText : "Metadata only"
    const chip = makeMetaChip(label, "good")
    chip.dataset.conflictCue = "metadata-only"
    chip.title = "Local edit changes metadata only — keeping remote drops no task content."
    metaRow.appendChild(chip)
  }

  const comparison = formatConflictComparisonLine(conflict, nowMs)
  if (comparison) {
    const p = el("p", "lc-small-print decision-context-line", comparison)
    p.dataset.conflictSummary = conflict.conflictId
    bodyHost.appendChild(p)
  } else {
    bodyHost.appendChild(el("p", "lc-small-print overview-snippet", truncateText(conflict.reason, 150)))
  }
}

/** Return open request holds (`SRQ-RAT-226`) for a live request item. */
export function openHoldsOf(req: LiveRequestItem): readonly LiveRequestHold[] {
  return (req.holds ?? []).filter((h) => h.state === "open")
}

function worktreeLabel(state: LiveRequestTriageSummary["worktree"]["state"]): string | undefined {
  switch (state) {
    case "present-dirty":
      return "worktree dirty"
    case "present-clean":
      return "worktree clean"
    case "landed":
      return "worktree landed"
    case "missing":
      return "worktree missing"
    default:
      return undefined
  }
}

function processLabel(req: LiveRequestItem): string | undefined {
  if (req.localControl?.running) {
    if (req.localControl.status === "busy") return "Running (busy)"
    if (req.localControl.status === "idle") return "Running (idle)"
    return "Running"
  }
  switch (req.triage?.processState) {
    case "running-busy":
      return "Running (busy)"
    case "running-idle":
      return "Running (idle)"
    case "not-running":
      return "Not running"
    default:
      return req.staleSignals?.includes("process-not-running") ? "Not running" : undefined
  }
}

/** Append explicit liveness, open-hold, no-reply default, stale, linked-task, and worktree chips on a live request card. */
export function appendLiveRequestContextChips(
  meta: HTMLElement,
  req: LiveRequestItem,
  maxStaleSignals = 4,
): void {
  const liveBadge = formatLocalLiveBadge(req.localControl)
  if (liveBadge) {
    const chip = makeMetaChip(liveBadge.label, liveBadge.tone)
    chip.dataset.liveness = req.localControl?.status === "busy" ? "running-busy" : "running-idle"
    meta.appendChild(chip)
  } else if (req.triage?.processState === "running-busy") {
    const chip = makeMetaChip("Running · busy", "warn")
    chip.dataset.liveness = "running-busy"
    meta.appendChild(chip)
  } else if (req.triage?.processState === "running-idle") {
    const chip = makeMetaChip("Running · idle", "good")
    chip.dataset.liveness = "running-idle"
    meta.appendChild(chip)
  } else if (
    req.triage?.processState === "not-running" &&
    !req.staleSignals?.includes("process-not-running")
  ) {
    const chip = makeMetaChip("Not running", "warn")
    chip.dataset.liveness = "not-running"
    meta.appendChild(chip)
  }

  const openHolds = openHoldsOf(req)
  if (openHolds.length > 0) {
    const holdChip = makeMetaChip(openHolds.length === 1 ? "Hold" : `${openHolds.length} holds`, "bad")
    holdChip.dataset.liveHoldCount = String(openHolds.length)
    holdChip.title = openHolds.map((h) => h.operation).join("; ")
    meta.appendChild(holdChip)
  }

  appendNoReplyDefaultChip(meta, req.noReplyDefault)
  appendRequestStaleSignalChips(meta, req.staleSignals, maxStaleSignals, req.triage)

  const lt = req.triage?.linkedTask
  const taskFlaggedByStale = Boolean(
    req.staleSignals?.some(
      (s) => s === "linked-task-closed" || s === "linked-task-reclaimed" || s === "linked-task-handed-off",
    ),
  )
  if (lt && !taskFlaggedByStale) {
    const tone = lt.effectiveStatus === "blocked" ? "bad" : lt.effectiveStatus === "ongoing" ? "accent" : undefined
    const chip = makeMetaChip(`${lt.shortId} · ${lt.effectiveStatus}`, tone)
    chip.dataset.liveTaskState = lt.effectiveStatus
    meta.appendChild(chip)
  }

  const wtState = req.triage?.worktree.state
  if (wtState === "present-dirty") {
    const chip = makeMetaChip("Worktree dirty", "accent")
    chip.dataset.worktreeState = wtState
    meta.appendChild(chip)
  } else if (wtState === "landed") {
    const chip = makeMetaChip("Worktree landed", "good")
    chip.dataset.worktreeState = wtState
    meta.appendChild(chip)
  }
}

/** Build a compact single-line triage summary explaining session liveness, linked task, worktree, and last activity age. */
export function buildLiveContextSummaryLine(req: LiveRequestItem, nowMs: number): string | undefined {
  const parts: string[] = []
  const proc = processLabel(req)
  if (proc) parts.push(proc)

  const lt = req.triage?.linkedTask
  if (lt) {
    if (lt.effectiveStatus === "closed") {
      const closedAge = lt.closedAt ? ` ${formatRelativeTime(lt.closedAt, nowMs)}` : ""
      parts.push(`${lt.shortId} ${lt.resolution ?? lt.status}${closedAge}`)
    } else if (lt.claimedByOtherSession) {
      parts.push(`${lt.shortId} reclaimed by another session`)
    } else if (lt.handoffTo) {
      parts.push(`${lt.shortId} handed off to ${lt.handoffTo}`)
    } else {
      parts.push(`${lt.shortId} ${lt.effectiveStatus}`)
    }
  }

  const wt = req.triage ? worktreeLabel(req.triage.worktree.state) : undefined
  if (wt) parts.push(wt)

  const activityIso = req.triage?.lastActivityAt
  if (activityIso) {
    parts.push(`last active ${formatRelativeTime(activityIso, nowMs)}`)
  }
  return parts.length > 0 ? parts.join(" · ") : undefined
}

/** Render the Open/Lifted Holds section inside the Live Request Detail Drawer (`SRQ-RAT-226`). */
export function renderLiveRequestHoldsSection(req: LiveRequestItem, nowMs: number): HTMLElement | undefined {
  const holds = req.holds ?? []
  if (holds.length === 0) return undefined
  const openHolds = holds.filter((h) => h.state === "open")
  const liftedHolds = holds.filter((h) => h.state === "lifted")
  const sec = el("section", "drawer-section")
  sec.dataset.liveHoldsSection = req.id
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", openHolds.length > 0 ? "Request Holds" : "Lifted Holds"))
  if (openHolds.length > 0) head.appendChild(el("span", "lc-count", `${openHolds.length} open`))
  sec.appendChild(head)

  for (const h of openHolds) {
    const box = el("div", "lc-explain-box")
    box.dataset.tone = "bad"
    box.dataset.holdState = "open"
    const content = el("div")
    content.appendChild(el("strong", "lc-explain-label", `Hold · ${formatRelativeTime(h.createdAt, nowMs)}`))
    content.appendChild(el("p", "note-body", h.operation))
    box.appendChild(content)
    sec.appendChild(box)
  }
  if (liftedHolds.length > 0) {
    const ul = el("ul", "lc-row-list")
    for (const h of liftedHolds) {
      const li = el("li", "lc-row")
      const main = el("div", "lc-row-main")
      main.appendChild(el("span", "lc-row-name", `Lifted: ${h.operation}`))
      if (h.answer) main.appendChild(el("span", "lc-small-print", h.answer))
      li.appendChild(main)
      if (h.liftedAt) li.appendChild(el("span", "lc-small-print", formatRelativeTime(h.liftedAt, nowMs)))
      ul.appendChild(li)
    }
    sec.appendChild(ul)
  }
  return sec
}

/** Render the progressive-disclosure Liveness & Triage Context section inside the Live Request Detail Drawer. */
export function renderLiveRequestTriageSection(
  req: LiveRequestItem,
  nowMs: number,
  onSelectTask: (taskId: string) => void,
): HTMLElement | undefined {
  const triage = req.triage
  const hasStale = Boolean(req.staleSignals && req.staleSignals.length > 0)
  if (!triage && !hasStale && !req.localControl) return undefined

  const sec = el("section", "drawer-section")
  sec.dataset.liveTriageSection = req.id
  sec.appendChild(el("h3", "lc-group-label", "Session Liveness & Triage"))
  const dl = el("dl", "lc-fact-list")
  const add = (label: string, val: string | Node, mono = false): void => {
    dl.appendChild(el("dt", "", label))
    const dd = el("dd", mono ? "lc-mono" : "")
    if (typeof val === "string") dd.textContent = val
    else dd.appendChild(val)
    dl.appendChild(dd)
  }

  const proc = processLabel(req) ?? "Unknown"
  const modeSuffix = req.localControl?.mode ? ` · ${req.localControl.mode}` : ""
  add("Process", `${proc}${modeSuffix}`)

  if (triage?.linkedTask) {
    const lt = triage.linkedTask
    const row = el("div", "chip-row")
    const btn = el("button", "lc-button lc-button-small lc-mono", lt.shortId)
    btn.type = "button"
    btn.addEventListener("click", () => onSelectTask(lt.id))
    row.appendChild(btn)
    const statusText =
      lt.effectiveStatus === "closed"
        ? `${lt.status}${lt.resolution && lt.resolution !== lt.status ? ` (${lt.resolution})` : ""}${lt.closedAt ? ` · ${formatRelativeTime(lt.closedAt, nowMs)}` : ""}`
        : lt.claimedByOtherSession
          ? `${lt.effectiveStatus} · reclaimed by another session`
          : lt.handoffTo
            ? `${lt.effectiveStatus} · handed off to ${lt.handoffTo}`
            : lt.effectiveStatus
    row.appendChild(makeMetaChip(statusText, lt.effectiveStatus === "closed" || lt.claimedByOtherSession ? "warn" : "accent"))
    add("Linked task", row)
  }

  if (triage) {
    const wt = worktreeLabel(triage.worktree.state) ?? "unknown"
    add("Worktree", triage.worktree.path ? `${wt} (${triage.worktree.path})` : wt, Boolean(triage.worktree.path))
    add("Last activity", `${formatRelativeTime(triage.lastActivityAt, nowMs)} (${formatTimestamp(triage.lastActivityAt)})`, true)
    if (triage.continuedByCount > 0) {
      add("Continuations", `${triage.continuedByCount} follow-up request${triage.continuedByCount === 1 ? "" : "s"} in session`)
    }
  }

  if (req.staleSignals && req.staleSignals.length > 0) {
    const sigRow = el("div", "chip-row")
    appendRequestStaleSignalChips(sigRow, req.staleSignals, req.staleSignals.length, triage)
    add("Stale signals", sigRow)
  }

  sec.appendChild(dl)
  return sec
}

/** Build a semantic verification-progress chip distinguishing failed, pending, and passed checks. */
export function makeVerificationProgressChip(sum: TaskVerificationSummary): HTMLSpanElement | undefined {
  if (sum.total === 0) return undefined
  if (sum.failed > 0) {
    return makeMetaChip(`${sum.failed} failed · ${sum.passed}/${sum.total}`, "bad", "Checks")
  }
  if (sum.pending > 0) {
    return makeMetaChip(`${sum.pending} pending (${sum.passed}/${sum.total})`, "warn", "Checks")
  }
  return makeMetaChip(`${sum.passed}/${sum.total} passed`, "good", "Checks")
}

/** Render a concise inline summary of failed/pending verification check titles (`SRQ-RAT-212`). */
export function renderTaskChecksPreview(
  task: TaskOverviewItem,
  onSelectTask: (taskId: string) => void,
): HTMLElement | undefined {
  const failed = task.failedChecks ?? []
  const pending = task.pendingChecks ?? []
  if (failed.length === 0 && pending.length === 0) return undefined

  const parts: string[] = []
  if (failed.length > 0) {
    const shown = failed.slice(0, MAX_INLINE_CHECKS).map((c) => truncateText(c, 58))
    const extra = task.verificationSummary.failed > shown.length ? ` +${task.verificationSummary.failed - shown.length}` : ""
    parts.push(`Failed (${task.verificationSummary.failed}): ${shown.join(" · ")}${extra}`)
  }
  if (pending.length > 0) {
    const slots = Math.max(1, MAX_INLINE_CHECKS - Math.min(failed.length, 1))
    const shown = pending.slice(0, slots).map((c) => truncateText(c, 58))
    const extra = task.verificationSummary.pending > shown.length ? ` +${task.verificationSummary.pending - shown.length}` : ""
    parts.push(`Pending (${task.verificationSummary.pending}): ${shown.join(" · ")}${extra}`)
  }

  const btn = el("button", "lc-text-button lc-small-print decision-checks-line", parts.join(" | "))
  btn.type = "button"
  btn.dataset.pendingChecksPreview = task.id
  btn.title = "Open task drawer to view or update verification checks"
  btn.addEventListener("click", () => onSelectTask(task.id))
  return btn
}

/** Format a predecessor pill value such as `t-08d574 (ongoing 3/4)` or `t-998877 (resolved)`. */
export function formatPredecessorStatusText(ref: TaskRef): string {
  const statusWord =
    ref.effectiveStatus && ref.effectiveStatus !== "closed" ? ref.effectiveStatus : ref.status
  const progress =
    ref.verificationSummary && ref.verificationSummary.total > 0
      ? ` ${ref.verificationSummary.passed}/${ref.verificationSummary.total}`
      : ""
  return `${ref.shortId} (${statusWord}${progress})`
}

function toneForPredecessor(ref: TaskRef): string {
  if (ref.status === "resolved") return "good"
  const eff = ref.effectiveStatus ?? ref.status
  if (eff === "ongoing") return "warn"
  if (eff === "blocked") return "bad"
  return "open"
}

/** Render clickable predecessor status pills (`blocked by t-08d574 (ongoing 3/4)`) (`SRQ-RAT-212`). */
export function renderPredecessorPillsRow(
  predecessors: readonly TaskRef[] | undefined,
  onSelectTask: (taskId: string) => void,
  onShowMore?: () => void,
): HTMLElement | undefined {
  if (!predecessors || predecessors.length === 0) return undefined
  const row = el("div", "chip-row decision-predecessors-row")
  row.dataset.predecessorsRow = "1"
  for (const pred of predecessors.slice(0, MAX_INLINE_PREDECESSORS)) {
    const btn = el("button", "lc-meta-chip decision-pill-btn")
    btn.type = "button"
    btn.dataset.tone = toneForPredecessor(pred)
    btn.dataset.predecessorId = pred.id
    btn.title = `${pred.shortId}: ${pred.title} (${pred.effectiveStatus ?? pred.status})`
    btn.appendChild(el("strong", "", "blocked by"))
    btn.appendChild(el("span", "", formatPredecessorStatusText(pred)))
    btn.addEventListener("click", () => onSelectTask(pred.id))
    row.appendChild(btn)
  }
  if (predecessors.length > MAX_INLINE_PREDECESSORS) {
    const more = el("button", "lc-text-button lc-small-print", `+${predecessors.length - MAX_INLINE_PREDECESSORS} more`)
    more.type = "button"
    more.addEventListener("click", () => (onShowMore ? onShowMore() : onSelectTask(predecessors[MAX_INLINE_PREDECESSORS]!.id)))
    row.appendChild(more)
  }
  return row
}
