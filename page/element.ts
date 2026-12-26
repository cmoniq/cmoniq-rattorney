import type { FocusStepStatus, TaskNoteKind, TaskStatus, VerificationStatus } from "./types.js"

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

/** Create a canonical `lc-telemetry-tag` status badge with LED dot. */
export function makeStatusTag(status: TaskStatus): HTMLSpanElement {
  const tag = el("span", `lc-telemetry-tag ${telemetryClassForStatus(status)}`)
  tag.appendChild(el("span", "lc-telemetry-led"))
  tag.appendChild(document.createTextNode(status))
  return tag
}

/** Create a canonical `lc-meta-chip` with optional semantic `data-tone` and lead label. */
export function makeMetaChip(text: string, tone?: string, label?: string): HTMLSpanElement {
  const chip = el("span", "lc-meta-chip")
  if (tone) chip.dataset.tone = tone
  if (label) chip.appendChild(el("strong", "", label))
  chip.appendChild(document.createTextNode(text))
  return chip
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
