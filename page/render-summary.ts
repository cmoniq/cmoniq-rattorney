import { el } from "./element.js"
import { hasActiveFilters, hasClosedOtherSelected, toggleClosedOther, type FilterState } from "./filters.js"
import type { TaskOverviewCounts, TaskStatus } from "./types.js"

export interface SummaryCallbacks {
  readonly onChange: () => void
  readonly onToggleAuditPlans: () => void
  readonly onReset: () => void
}

interface KpiSpec {
  readonly label: string
  readonly value: number
  readonly tone?: string
  readonly active: boolean
  readonly onClick: () => void
}

function makeToggleChip(
  label: string,
  checked: boolean,
  count: number | undefined,
  extraClass: string,
  onClick: () => void,
): HTMLButtonElement {
  const chip = el("button", `lc-chip${extraClass ? ` ${extraClass}` : ""}`)
  chip.type = "button"
  chip.setAttribute("role", "switch")
  chip.setAttribute("aria-checked", String(checked))
  const track = el("span", "lc-chip-track")
  track.setAttribute("aria-hidden", "true")
  track.appendChild(el("span", "lc-chip-thumb"))
  chip.appendChild(track)
  chip.appendChild(el("span", "", label))
  if (count !== undefined) {
    chip.appendChild(el("span", "lc-chip-count", String(count)))
  }
  chip.addEventListener("click", onClick)
  return chip
}

/** Render the top KPI summary strip with click-to-filter tiles. */
export function renderSummaryStrip(
  container: HTMLElement,
  counts: TaskOverviewCounts,
  state: FilterState,
  onChange: () => void,
): void {
  const selectSingleStatus = (status: TaskStatus): void => {
    const alreadyOnly = state.statuses.size === 1 && state.statuses.has(status) && !state.readyOnly
    state.statuses.clear()
    state.readyOnly = false
    if (!alreadyOnly) state.statuses.add(status)
    onChange()
  }

  const tiles: readonly KpiSpec[] = [
    {
      label: "Total",
      value: counts.total,
      active: state.statuses.size === 0 && !state.readyOnly && !state.claimedOnly && !state.batchOnly,
      onClick: () => {
        state.statuses.clear()
        state.readyOnly = false
        state.claimedOnly = false
        state.batchOnly = false
        onChange()
      },
    },
    {
      label: "Ready now",
      value: counts.ready,
      tone: "good",
      active: state.readyOnly,
      onClick: () => {
        state.readyOnly = !state.readyOnly
        onChange()
      },
    },
    {
      label: "Ongoing",
      value: counts.byStatus.ongoing,
      tone: "warn",
      active: state.statuses.size === 1 && state.statuses.has("ongoing"),
      onClick: () => selectSingleStatus("ongoing"),
    },
    {
      label: "Open",
      value: counts.byStatus.open,
      tone: "open",
      active: state.statuses.size === 1 && state.statuses.has("open"),
      onClick: () => selectSingleStatus("open"),
    },
    {
      label: "Blocked",
      value: counts.byStatus.blocked,
      tone: counts.byStatus.blocked > 0 ? "bad" : undefined,
      active: state.statuses.size === 1 && state.statuses.has("blocked"),
      onClick: () => selectSingleStatus("blocked"),
    },
    {
      label: "Resolved",
      value: counts.byStatus.resolved,
      tone: "good",
      active: state.statuses.size === 1 && state.statuses.has("resolved"),
      onClick: () => selectSingleStatus("resolved"),
    },
  ]

  container.replaceChildren()
  for (const tile of tiles) {
    const btn = el("button", "lc-kpi kpi-btn")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(tile.active))
    if (tile.tone) btn.dataset.tone = tile.tone
    btn.appendChild(el("span", "lc-kpi-lbl", tile.label))
    btn.appendChild(el("span", "lc-kpi-val", String(tile.value)))
    btn.addEventListener("click", tile.onClick)
    container.appendChild(btn)
  }
}

/** Render status and scope toggle chips inside the filter bar. */
export function renderFilterChips(
  container: HTMLElement,
  counts: TaskOverviewCounts,
  state: FilterState,
  callbacks: SummaryCallbacks,
): void {
  container.replaceChildren()

  const toggleStatus = (status: TaskStatus): void => {
    if (state.statuses.has(status)) state.statuses.delete(status)
    else state.statuses.add(status)
    callbacks.onChange()
  }

  const statusChips: readonly (readonly [TaskStatus, string, string])[] = [
    ["backlog", "Backlog", ""],
    ["open", "Open", ""],
    ["ongoing", "Ongoing", "chip-stale"],
    ["blocked", "Blocked", "chip-drifted"],
    ["resolved", "Resolved", "chip-aligned"],
  ]

  for (const [status, label, extraClass] of statusChips) {
    container.appendChild(
      makeToggleChip(label, state.statuses.has(status), counts.byStatus[status], extraClass, () => toggleStatus(status)),
    )
  }

  const closedOtherCount = counts.byStatus.declined + counts.byStatus.dropped + counts.byStatus.superseded
  if (closedOtherCount > 0 || hasClosedOtherSelected(state)) {
    container.appendChild(
      makeToggleChip("Closed other", hasClosedOtherSelected(state), closedOtherCount, "", () => {
        toggleClosedOther(state)
        callbacks.onChange()
      }),
    )
  }

  container.appendChild(el("span", "lc-divider"))

  container.appendChild(
    makeToggleChip("Ready now", state.readyOnly, counts.ready, "chip-aligned", () => {
      state.readyOnly = !state.readyOnly
      callbacks.onChange()
    }),
  )
  container.appendChild(
    makeToggleChip("Claimed", state.claimedOnly, counts.claimed, "chip-stale", () => {
      state.claimedOnly = !state.claimedOnly
      callbacks.onChange()
    }),
  )
  container.appendChild(
    makeToggleChip("Batch", state.batchOnly, counts.batch, "", () => {
      state.batchOnly = !state.batchOnly
      callbacks.onChange()
    }),
  )
  container.appendChild(
    makeToggleChip(
      "Include audit-plans",
      state.includeAuditPlans,
      counts.auditPlansTotal,
      "chip-ai",
      callbacks.onToggleAuditPlans,
    ),
  )

  if (hasActiveFilters(state)) {
    container.appendChild(el("span", "filter-spacer"))
    const resetBtn = el("button", "lc-text-button", "Reset filters")
    resetBtn.type = "button"
    resetBtn.addEventListener("click", callbacks.onReset)
    container.appendChild(resetBtn)
  }
}
