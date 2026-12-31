import type {
  EffectiveTaskStatus,
  FocusStepStatus,
  TaskHoldReason,
  TaskNoteKind,
  TaskStatus,
  VerificationStatus,
} from "./types.js"

/** Look up an element by ID, failing fast if markup drifts. */
export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw new Error(`Missing required element #${id}`)
  return found as T
}

/** Create an HTML element with optional class name and text content. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** Create a canonical `lc-telemetry-tag` badge with LED dot for any label and status class. */
export function makeTelemetryTag(label: string, statusClass: string): HTMLSpanElement {
  const tag = el("span", `lc-telemetry-tag ${statusClass}`)
  tag.appendChild(el("span", "lc-telemetry-led"))
  tag.appendChild(document.createTextNode(label))
  return tag
}

/** Create a canonical `lc-telemetry-tag` status badge with LED dot for a task status. */
export function makeStatusTag(status: TaskStatus): HTMLSpanElement {
  return makeTelemetryTag(status, telemetryClassForStatus(status))
}

/** Create a canonical `lc-telemetry-tag` badge for a task's derived effective classification. */
export function makeEffectiveStatusTag(status: EffectiveTaskStatus): HTMLSpanElement {
  return makeTelemetryTag(status, telemetryClassForEffectiveStatus(status))
}

/** Human-readable short label for a structured hold reason. */
export function labelForHoldReason(reason: TaskHoldReason): string {
  switch (reason) {
    case "manual-block":
      return "Manual block"
    case "deadlocked-predecessor":
      return "Deadlocked dependency"
    case "blocked-predecessor":
      return "Upstream blocked"
    case "vetoed":
      return "Vetoed"
    case "predecessors":
      return "Waiting on predecessors"
    case "quota-window":
      return "Waiting for quota window"
    case "stale-lease":
      return "Lease expired"
    case "wake-up":
      return "Wake-up scheduled"
    case "handoff-wait":
      return "Handoff scheduled"
    case "human-handoff":
      return "Human handoff"
    case "conflicting-task":
      return "Conflicting task in progress"
  }
}

/** Semantic Ligne Claire tone for a structured hold reason. */
export function toneForHoldReason(reason: TaskHoldReason): string {
  switch (reason) {
    case "manual-block":
    case "deadlocked-predecessor":
    case "blocked-predecessor":
    case "vetoed":
    case "human-handoff":
      return "bad"
    case "stale-lease":
      return "warn"
    case "predecessors":
    case "quota-window":
    case "handoff-wait":
    case "conflicting-task":
      return "open"
    case "wake-up":
      return "other"
  }
}

/** Create a canonical `lc-review-pill` key/value stub pill used on cardstock tickets. */
export function makeReviewPill(key: string, value: string, tone?: "good" | "bad" | "quiet"): HTMLSpanElement {
  const cls = tone ? `lc-review-pill rp-${tone}` : "lc-review-pill"
  const pill = el("span", cls)
  pill.appendChild(el("span", "rp-key", key))
  pill.appendChild(el("span", "", value))
  return pill
}

/** Collapse whitespace and truncate a text snippet for cardstock ticket previews. */
export function truncateText(text: string, maxChars = 110): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  if (oneLine.length <= maxChars) return oneLine
  return `${oneLine.slice(0, maxChars - 1)}…`
}

/** Create a canonical `lc-meta-chip` with optional semantic `data-tone` and lead label. */
export function makeMetaChip(text: string, tone?: string, label?: string): HTMLSpanElement {
  const chip = el("span", "lc-meta-chip")
  if (tone) chip.dataset.tone = tone
  if (label) {
    chip.appendChild(el("strong", "", label))
    chip.appendChild(el("span", "", text))
  } else {
    chip.appendChild(document.createTextNode(text))
  }
  return chip
}

/** Create a canonical `.lc-loading` replacement indicator clearing stale content during async loads. */
export function makeLoadingState(label: string, inline = false): HTMLDivElement {
  const wrap = el("div", inline ? "lc-loading is-inline" : "lc-loading")
  wrap.setAttribute("role", "status")
  wrap.setAttribute("aria-live", "polite")
  const icon = el("span", "lc-loading-icon")
  icon.setAttribute("aria-hidden", "true")
  wrap.appendChild(icon)
  wrap.appendChild(el("span", "lc-loading-label", label))
  return wrap
}

/** Create a canonical quiet `.lc-empty-icon` circle badge for `.lc-empty-state` panels. */
export function makeEmptyIcon(): HTMLSpanElement {
  const wrap = el("span", "lc-empty-icon")
  wrap.setAttribute("aria-hidden", "true")
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("class", "lc-icon")
  svg.setAttribute("viewBox", "0 0 20 20")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.75")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  const circle = document.createElementNS(ns, "circle")
  circle.setAttribute("cx", "10")
  circle.setAttribute("cy", "10")
  circle.setAttribute("r", "7.5")
  const path = document.createElementNS(ns, "path")
  path.setAttribute("d", "M7 10.2l2 2 4-4.4")
  svg.append(circle, path)
  wrap.appendChild(svg)
  return wrap
}

export function telemetryClassForStatus(status: TaskStatus): string {
  switch (status) {
    case "resolved":
      return "st-aligned"
    case "blocked":
      return "st-drifted"
    case "ongoing":
      return "st-stale"
    case "open":
      return "st-unimplemented"
    case "backlog":
      return "st-orphan"
    case "declined":
    case "dropped":
    case "superseded":
      return "st-quiet"
  }
}

export function toneForStatus(status: TaskStatus): string {
  switch (status) {
    case "resolved":
      return "good"
    case "blocked":
      return "bad"
    case "ongoing":
      return "warn"
    case "open":
      return "open"
    case "backlog":
      return "other"
    case "declined":
    case "dropped":
    case "superseded":
      return "other"
  }
}

export function telemetryClassForEffectiveStatus(status: EffectiveTaskStatus): string {
  switch (status) {
    case "blocked":
      return "st-drifted"
    case "ongoing":
      return "st-stale"
    case "open":
      return "st-unimplemented"
    case "waiting":
      return "st-quiet"
    case "backlog":
      return "st-orphan"
    case "closed":
      return "st-quiet"
  }
}

export function toneForEffectiveStatus(status: EffectiveTaskStatus): string {
  switch (status) {
    case "blocked":
      return "bad"
    case "ongoing":
      return "warn"
    case "open":
      return "open"
    case "waiting":
      return "draft"
    case "backlog":
      return "other"
    case "closed":
      return "other"
  }
}

export function telemetryClassForVerification(status: VerificationStatus): string {
  switch (status) {
    case "passed":
      return "st-aligned"
    case "failed":
      return "st-drifted"
    case "skipped":
      return "st-quiet"
    case "pending":
      return "st-unimplemented"
  }
}

export function telemetryClassForFocusStep(status: FocusStepStatus): string {
  switch (status) {
    case "completed":
      return "st-aligned"
    case "active":
      return "st-stale"
    case "skipped":
      return "st-quiet"
    case "pending":
      return "st-unimplemented"
  }
}

export function toneForNoteKind(kind: TaskNoteKind | undefined): string {
  if (kind === "problem") return "bad"
  if (kind === "handoff") return "warn"
  return "open"
}

/** Format an ISO timestamp compactly as relative elapsed time with full UTC timestamp available for titles. */
export function formatRelativeTime(iso: string | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "—"
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  const diffSec = Math.round((nowMs - parsed) / 1000)
  const absSec = Math.abs(diffSec)
  const suffix = diffSec >= 0 ? "ago" : "from now"
  if (absSec < 45) return diffSec >= 0 ? "just now" : "in <1m"
  if (absSec < 3600) return `${Math.round(absSec / 60)}m ${suffix}`
  if (absSec < 86_400) return `${Math.round(absSec / 3600)}h ${suffix}`
  if (absSec < 86_400 * 30) return `${Math.round(absSec / 86_400)}d ${suffix}`
  return iso.slice(0, 10)
}

/** Format an ISO timestamp as `YYYY-MM-DD HH:MM UTC` for inspection panels. */
export function formatTimestamp(iso: string | undefined): string {
  if (!iso) return "—"
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return `${new Date(parsed).toISOString().slice(0, 16).replace("T", " ")} UTC`
}

/** Format a weekly room share fraction (e.g. `0.03`) as a percentage (`3%`). */
export function formatPercent(share: number | undefined): string {
  if (share === undefined || Number.isNaN(share)) return "—"
  return `${(share * 100).toFixed(share * 100 < 10 ? 1 : 0)}%`
}

/** Format a duration in hours compactly (`18m`, `3.2h`, `2.4d`). */
export function formatDurationHours(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || Number.isNaN(hours) || hours < 0) return "—"
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`
  if (hours < 48) return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)}h`
  return `${(hours / 24).toFixed(1)}d`
}

/** Format elapsed duration between two ISO timestamps, or `undefined` if invalid. */
export function formatCycleDuration(startIso: string | undefined, endIso: string | undefined): string | undefined {
  if (!startIso || !endIso) return undefined
  const start = Date.parse(startIso)
  const end = Date.parse(endIso)
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return undefined
  return formatDurationHours((end - start) / 3_600_000)
}

/** Format a scheduled 5h batch window compactly (`Dec 26 · 08:00–13:00`). */
export function formatWindowRange(startIso: string, endIso: string): string {
  const start = Date.parse(startIso)
  const end = Date.parse(endIso)
  if (Number.isNaN(start) || Number.isNaN(end)) return `${startIso}–${endIso}`
  const startDate = new Date(start)
  const endDate = new Date(end)
  const day = startDate.toLocaleDateString(undefined, { month: "short", day: "numeric" })
  const fmtTime = (d: Date) =>
    d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })
  return `${day} · ${fmtTime(startDate)}–${fmtTime(endDate)}`
}

/** Parse a `handoff.after` UTC date (`YYYY-MM-DD`) or ISO-8601 timestamp into epoch ms. */
export function parseHandoffAfterEpochMs(after: string | undefined): number | undefined {
  if (!after) return undefined
  const trimmed = after.trim()
  if (!trimmed) return undefined
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00.000Z` : trimmed
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? undefined : parsed
}

export interface FormattedHandoffAfter {
  readonly due: boolean
  readonly short: string
  readonly full: string
}

/** Format `handoff.after` with relative countdown plus explicit local and UTC time (`SRQ-RAT-213`). */
export function formatHandoffAfter(
  after: string | undefined,
  nowMs: number = Date.now(),
): FormattedHandoffAfter | undefined {
  const ms = parseHandoffAfterEpochMs(after)
  if (ms === undefined) return undefined
  const date = new Date(ms)
  const utcText = `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`
  const localDay = date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
  const localTime = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })
  const localText = `${localDay} ${localTime} local`
  if (ms <= nowMs) {
    return {
      due: true,
      short: "Due now",
      full: `Due now (${localText} · ${utcText})`,
    }
  }
  const diffSec = Math.round((ms - nowMs) / 1000)
  const short =
    diffSec < 60
      ? "in <1m"
      : diffSec < 3600
        ? `in ${Math.round(diffSec / 60)}m`
        : diffSec < 86_400
          ? `in ${Math.round(diffSec / 3600)}h`
          : `in ${Math.round(diffSec / 86_400)}d`
  return {
    due: false,
    short,
    full: `${short} · ${localText} (${utcText})`,
  }
}
