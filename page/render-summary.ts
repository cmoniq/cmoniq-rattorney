import { el } from "./element.js"
import { DEFAULT_VISIBLE_LIMIT, type FilterState } from "./filters.js"
import type { EffectiveTaskStatus, TaskOverviewCounts, ViewMode } from "./types.js"
export { renderFilterGroups } from "./render-filter-groups.js"

export interface SummaryCallbacks {
  readonly onChange: () => void
  readonly onSwitchView: (view: ViewMode) => void
  readonly onToggleAuditPlans: () => void
}

interface KpiSpec {
  readonly label: string
  readonly value: number
  readonly tone?: string
  readonly active: boolean
  readonly onClick: () => void
}

/** Render the top KPI summary strip with quick click-to-filter & view navigation. */
export function renderSummaryStrip(
  container: HTMLElement,
  counts: TaskOverviewCounts,
  state: FilterState,
  callbacks: Pick<SummaryCallbacks, "onChange" | "onSwitchView">,
): void {
  const ensureTaskListView = (): void => {
    if (state.view === "chains" || state.view === "closed" || state.view === "changes" || state.view === "planned") {
      state.view = "tickets"
    }
  }

  const selectSingleEffectiveStatus = (status: EffectiveTaskStatus): void => {
    ensureTaskListView()
    const alreadyOnly =
      state.effectiveStatuses.size === 1 &&
      state.effectiveStatuses.has(status) &&
      state.statuses.size === 0 &&
      !state.readyOnly
    state.statuses.clear()
    state.effectiveStatuses.clear()
    state.readyOnly = false
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    if (alreadyOnly) {
      state.activeOnly = true
    } else {
      state.activeOnly = status !== "closed"
      state.effectiveStatuses.add(status)
    }
    callbacks.onChange()
  }

  const eff = counts.byEffectiveStatus
  const tiles: readonly KpiSpec[] = [
    {
      label: "Active",
      value: counts.active,
      active:
        (state.view === "tickets" || state.view === "board" || state.view === "table") &&
        state.activeOnly &&
        state.statuses.size === 0 &&
        state.effectiveStatuses.size === 0 &&
        !state.readyOnly &&
        state.claimMode === "" &&
        state.batchMode === "",
      onClick: () => {
        ensureTaskListView()
        state.activeOnly = true
        state.statuses.clear()
        state.effectiveStatuses.clear()
        state.readyOnly = false
        state.claimMode = ""
        state.batchMode = ""
        state.visibleLimit = DEFAULT_VISIBLE_LIMIT
        callbacks.onChange()
      },
    },
    {
      label: "Blocked",
      value: eff.blocked,
      tone: eff.blocked > 0 ? "bad" : undefined,
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("blocked"),
      onClick: () => selectSingleEffectiveStatus("blocked"),
    },
    {
      label: "Ongoing",
      value: eff.ongoing,
      tone: "warn",
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("ongoing"),
      onClick: () => selectSingleEffectiveStatus("ongoing"),
    },
    {
      label: "Open",
      value: eff.open,
      tone: "good",
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("open"),
      onClick: () => selectSingleEffectiveStatus("open"),
    },
    {
      label: "Waiting",
      value: eff.waiting,
      tone: "open",
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("waiting"),
      onClick: () => selectSingleEffectiveStatus("waiting"),
    },
    {
      label: "Backlog",
      value: eff.backlog,
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("backlog"),
      onClick: () => selectSingleEffectiveStatus("backlog"),
    },
    {
      label: "Closed",
      value: counts.terminal,
      tone: "good",
      active: state.view === "closed",
      onClick: () => callbacks.onSwitchView("closed"),
    },
  ]

  container.replaceChildren()
  if (counts.total === 0) {
    container.hidden = true
    return
  }
  container.hidden = false
  for (const tile of tiles) {
    const btn = el("button", "lc-summary-item")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(tile.active))
    if (tile.tone) btn.dataset.tone = tile.tone
    btn.appendChild(el("span", "lc-summary-value", String(tile.value)))
    btn.appendChild(el("span", "lc-summary-label", tile.label))
    btn.addEventListener("click", tile.onClick)
    container.appendChild(btn)
  }
}
