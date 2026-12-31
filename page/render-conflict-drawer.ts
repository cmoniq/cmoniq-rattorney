import { resolveParkedConflict, type ConflictKeepChoice } from "./action-client.js"
import { el, formatRelativeTime, formatTimestamp, makeMetaChip, makeTelemetryTag } from "./element.js"
import { makeCliCopyRow } from "./handoff-client.js"
import type { BackendTopologyStatus } from "./render-backend.js"

export interface ConflictSideSummary {
  readonly status?: string
  readonly resolution?: string
  readonly closed?: boolean
  readonly closedAt?: string
  readonly updatedAt?: string
  readonly title?: string
}

export type ConflictFieldCategory = "status" | "content" | "metadata"

export interface ConflictFieldChange {
  readonly field: string
  readonly label: string
  readonly category: ConflictFieldCategory
  readonly remoteSummary?: string
  readonly localSummary?: string
}

export interface ParkedConflictDiffSummary {
  readonly remote?: ConflictSideSummary
  readonly local?: ConflictSideSummary
  readonly remoteRev?: string
  readonly baseRev?: string
  readonly remoteClosed: boolean
  readonly metadataOnlyLocal: boolean
  readonly changedFields: readonly ConflictFieldChange[]
  readonly summaryText: string
}

export interface ParkedConflictSummary {
  readonly conflictId: string
  readonly db: "tasks" | "incidents" | "memories"
  readonly recordId: string
  readonly shortId?: string
  readonly title?: string
  readonly reason: string
  readonly at: string
  readonly session?: string
  readonly resolveCommand: string
  readonly keepCommand: string
  readonly diff?: ParkedConflictDiffSummary
}

function makeSection(title: string, countText?: string): HTMLElement {
  const sec = el("section", "drawer-section")
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", title))
  if (countText) head.appendChild(el("span", "lc-count", countText))
  sec.appendChild(head)
  return sec
}

function addFact(dl: HTMLDListElement, label: string, value: string, mono = false): void {
  dl.appendChild(el("dt", "", label))
  dl.appendChild(el("dd", mono ? "lc-mono" : "", value))
}

function toneForCategory(category: ConflictFieldCategory): string {
  if (category === "status") return "warn"
  if (category === "content") return "bad"
  return "other"
}

/** Build the single-line remote-vs-local comparison text shown on conflict cards and drawers. */
export function formatConflictComparisonLine(conflict: ParkedConflictSummary, nowMs: number): string | undefined {
  const diff = conflict.diff
  if (!diff) return undefined
  const remotePart = diff.remote
    ? [
        diff.remote.status ?? (diff.remote.closed ? "closed" : "present"),
        diff.remote.closedAt
          ? formatRelativeTime(diff.remote.closedAt, nowMs)
          : diff.remote.updatedAt
            ? formatRelativeTime(diff.remote.updatedAt, nowMs)
            : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
    : "unavailable"
  const localStatus = diff.local?.status
  const localDetails = [localStatus, diff.summaryText].filter(Boolean).join(" · ")
  return `Board: ${remotePart} vs Local: ${localDetails || "modified"}`
}

/** Populate the shared detail drawer for a parked offline sync conflict (`SRQ-RAT-212`, `SRQ-RAT-214`). */
export function renderConflictDrawer(
  headBadges: HTMLElement,
  titleEl: HTMLElement,
  bodyEl: HTMLElement,
  conflict: ParkedConflictSummary,
  nowMs: number,
  callbacks: {
    readonly onSelectTask?: (taskId: string) => void
    readonly onResolved?: (backend: BackendTopologyStatus, keep: ConflictKeepChoice) => void
    readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
  } = {},
): void {
  const diff = conflict.diff
  headBadges.replaceChildren()
  headBadges.appendChild(makeTelemetryTag("Sync conflict", "st-stale"))
  headBadges.appendChild(makeMetaChip(conflict.db, "warn"))
  if (conflict.shortId) headBadges.appendChild(el("span", "lc-mono lc-small-print", conflict.shortId))
  if (diff?.remoteClosed) {
    headBadges.appendChild(makeMetaChip(`Board closed (${diff.remote?.status ?? "closed"})`, "accent"))
  }
  if (diff?.metadataOnlyLocal) {
    headBadges.appendChild(makeMetaChip("Metadata-only local edit", "good"))
  }

  titleEl.textContent = conflict.title ?? conflict.shortId ?? conflict.recordId
  bodyEl.replaceChildren()

  // 1. High-signal decision callout (already-closed remote & metadata-only cue)
  if (diff) {
    const callout = el("div", "lc-explain-box")
    callout.dataset.conflictCallout = diff.remoteClosed && diff.metadataOnlyLocal ? "safe-keep-remote" : diff.remoteClosed ? "remote-closed" : diff.metadataOnlyLocal ? "metadata-only" : "content-diff"
    if (diff.remoteClosed && diff.metadataOnlyLocal) {
      callout.dataset.tone = "good"
      const closedAge = diff.remote?.closedAt ? ` · ${formatRelativeTime(diff.remote.closedAt, nowMs)}` : ""
      callout.appendChild(
        el(
          "p",
          "note-body",
          `Board record is already closed (${diff.remote?.status ?? "closed"}${closedAge}). Local edit touches ${diff.summaryText} — keeping remote drops no task content.`,
        ),
      )
    } else if (diff.remoteClosed) {
      callout.dataset.tone = "warn"
      const closedAge = diff.remote?.closedAt ? ` · ${formatRelativeTime(diff.remote.closedAt, nowMs)}` : ""
      callout.appendChild(
        el(
          "p",
          "note-body",
          `Board record is already closed (${diff.remote?.status ?? "closed"}${closedAge}), while local also differs on ${diff.summaryText}. Inspect the field diff below before deciding.`,
        ),
      )
    } else if (diff.metadataOnlyLocal) {
      callout.dataset.tone = "accent"
      callout.appendChild(
        el(
          "p",
          "note-body",
          `Local edit only touches metadata (${diff.summaryText}) — no task content fields diverge.`,
        ),
      )
    } else if (!diff.remote) {
      callout.dataset.tone = "warn"
      callout.appendChild(
        el(
          "p",
          "note-body",
          "Remote record version is not present in the local cache. Inspect the task or run CLI conflict resolution before overwriting.",
        ),
      )
    } else {
      callout.dataset.tone = "warn"
      callout.appendChild(
        el("p", "note-body", `Divergent fields between board and local version: ${diff.summaryText}.`),
      )
    }
    bodyEl.appendChild(callout)
  }

  // 2. Direct 1-click resolution controls
  const actionCard = el("section", "lc-card is-compact lc-attn-primary live-respond-card")
  actionCard.dataset.tone = diff?.remoteClosed && diff?.metadataOnlyLocal ? "accent" : "warn"
  actionCard.dataset.conflictDrawerActions = conflict.conflictId

  const errBox = el("div", "lc-explain-box")
  errBox.dataset.tone = "bad"
  errBox.setAttribute("role", "alert")
  errBox.hidden = true
  actionCard.appendChild(errBox)

  const btnRow = el("div", "chip-row")
  const preferRemote = Boolean(diff?.remoteClosed && diff?.metadataOnlyLocal)
  const keepRemoteBtn = el(
    "button",
    `lc-button lc-button-small${preferRemote ? " lc-button-primary" : ""}`,
    "Keep remote",
  )
  keepRemoteBtn.type = "button"
  keepRemoteBtn.dataset.action = "drawer-conflict-remote"

  const keepLocalBtn = el("button", "lc-button lc-button-small", "Keep local")
  keepLocalBtn.type = "button"
  keepLocalBtn.dataset.action = "drawer-conflict-local"

  const btns = [keepRemoteBtn, keepLocalBtn]
  const runResolve = (keep: ConflictKeepChoice): void => {
    errBox.hidden = true
    for (const b of btns) b.disabled = true
    void resolveParkedConflict(conflict.conflictId, keep).then((res) => {
      for (const b of btns) b.disabled = false
      if (!res.ok) {
        errBox.replaceChildren(el("p", "note-body", res.detail))
        errBox.hidden = false
        return
      }
      callbacks.onResolved?.(res.backend, keep)
    })
  }
  keepRemoteBtn.addEventListener("click", () => runResolve("remote"))
  keepLocalBtn.addEventListener("click", () => runResolve("local"))
  btnRow.appendChild(keepRemoteBtn)
  btnRow.appendChild(keepLocalBtn)

  if (conflict.db === "tasks" && callbacks.onSelectTask) {
    const taskBtn = el("button", "lc-button lc-button-small", `Open task ${conflict.shortId ?? ""}`.trim())
    taskBtn.type = "button"
    taskBtn.dataset.action = "drawer-conflict-open-task"
    taskBtn.addEventListener("click", () => callbacks.onSelectTask?.(conflict.recordId))
    btnRow.appendChild(taskBtn)
  }
  actionCard.appendChild(btnRow)
  bodyEl.appendChild(actionCard)

  // 3. Remote vs Local side-by-side status & timestamp facts
  const statusSec = makeSection("Board vs Local Status")
  const dl = el("dl", "lc-fact-list")
  if (diff?.remote) {
    const rStatus = diff.remote.resolution && diff.remote.resolution !== diff.remote.status
      ? `${diff.remote.status ?? "present"} (${diff.remote.resolution})`
      : (diff.remote.status ?? "present")
    addFact(dl, "Board status", rStatus, true)
    if (diff.remote.closedAt) {
      addFact(dl, "Board closed", `${formatRelativeTime(diff.remote.closedAt, nowMs)} (${formatTimestamp(diff.remote.closedAt)})`, true)
    } else if (diff.remote.updatedAt) {
      addFact(dl, "Board updated", `${formatRelativeTime(diff.remote.updatedAt, nowMs)} (${formatTimestamp(diff.remote.updatedAt)})`, true)
    }
  } else {
    addFact(dl, "Board status", "Unavailable in local cache")
  }
  if (diff?.local) {
    addFact(dl, "Local status", diff.local.status ?? "present", true)
    if (diff.local.updatedAt) {
      addFact(dl, "Local updated", `${formatRelativeTime(diff.local.updatedAt, nowMs)} (${formatTimestamp(diff.local.updatedAt)})`, true)
    }
  }
  addFact(dl, "Conflict detected", `${formatRelativeTime(conflict.at, nowMs)} (${formatTimestamp(conflict.at)})`, true)
  if (conflict.session) addFact(dl, "Session", conflict.session, true)
  if (diff?.remoteRev) addFact(dl, "Board rev", diff.remoteRev, true)
  if (diff?.baseRev) addFact(dl, "Local base rev", diff.baseRev, true)
  addFact(dl, "Reason", conflict.reason)
  statusSec.appendChild(dl)
  bodyEl.appendChild(statusSec)

  // 4. Field-level diff breakdown
  const changes = diff?.changedFields ?? []
  const diffSec = makeSection("Field Differences", String(changes.length))
  if (changes.length === 0) {
    diffSec.appendChild(
      el(
        "p",
        "lc-small-print",
        diff?.remote
          ? "No semantic field differences detected between board and local versions."
          : "Field diff unavailable without cached remote record.",
      ),
    )
  } else {
    const ul = el("ul", "lc-row-list")
    for (const change of changes) {
      const li = el("li", "lc-row conflict-diff-row")
      li.dataset.diffField = change.field
      li.dataset.diffCategory = change.category
      const main = el("div", "lc-row-main")
      const labelRow = el("div", "chip-row")
      labelRow.appendChild(el("span", "lc-row-name lc-mono", change.label))
      labelRow.appendChild(makeMetaChip(change.category, toneForCategory(change.category)))
      main.appendChild(labelRow)
      const values = el("div", "conflict-diff-values")
      values.appendChild(el("p", "lc-small-print conflict-diff-val", `Board: ${change.remoteSummary ?? "none"}`))
      values.appendChild(el("p", "lc-small-print conflict-diff-val", `Local: ${change.localSummary ?? "none"}`))
      main.appendChild(values)
      li.appendChild(main)
      ul.appendChild(li)
    }
    diffSec.appendChild(ul)
  }
  bodyEl.appendChild(diffSec)

  // 5. CLI fallback
  const cliFold = el("details", "lc-disclosure")
  cliFold.appendChild(el("summary", "", "CLI commands"))
  const cliBody = el("div", "lc-disclosure-body cli-copy-list")
  cliBody.appendChild(makeCliCopyRow("Keep remote version", conflict.resolveCommand, callbacks.onToast))
  cliBody.appendChild(makeCliCopyRow("Keep local version", conflict.keepCommand, callbacks.onToast))
  cliFold.appendChild(cliBody)
  bodyEl.appendChild(cliFold)
}
