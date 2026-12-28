import { el } from "./element.js"
import {
  DEFAULT_VISIBLE_LIMIT,
  hasClosedOtherSelected,
  isTerminalTaskStatus,
  matchesTaskFilter,
  toggleClosedOther,
  type FilterState,
} from "./filters.js"
import type { TaskOverviewCounts, TaskOverviewItem, TaskStatus, ViewMode } from "./types.js"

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

function countMatching(
  allItems: readonly TaskOverviewItem[],
  state: FilterState,
  overrides: Partial<FilterState>,
  nowMs: number,
): number {
  let total = 0
  for (const item of allItems) {
    if (matchesTaskFilter(item, state, overrides, nowMs)) total += 1
  }
  return total
}

function makeFilterGroup(legendText: string): { fieldset: HTMLFieldSetElement; options: HTMLDivElement } {
  const fieldset = el("fieldset", "lc-filter-group")
  fieldset.appendChild(el("legend", "lc-group-label", legendText))
  const options = el("div", "lc-filter-options")
  fieldset.appendChild(options)
  return { fieldset, options }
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

  const selectSingleStatus = (status: TaskStatus): void => {
    ensureTaskListView()
    const alreadyOnly = state.statuses.size === 1 && state.statuses.has(status) && !state.readyOnly
    state.statuses.clear()
    state.readyOnly = false
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    if (alreadyOnly) {
      state.activeOnly = true
    } else {
      state.activeOnly = !isTerminalTaskStatus(status)
      state.statuses.add(status)
    }
    callbacks.onChange()
  }

  const tiles: readonly KpiSpec[] = [
    {
      label: "Active",
      value: counts.active,
      active:
        (state.view === "tickets" || state.view === "board" || state.view === "table") &&
        state.activeOnly &&
        state.statuses.size === 0 &&
        !state.readyOnly &&
        state.claimMode === "" &&
        state.batchMode === "",
      onClick: () => {
        ensureTaskListView()
        state.activeOnly = true
        state.statuses.clear()
        state.readyOnly = false
        state.claimMode = ""
        state.batchMode = ""
        state.visibleLimit = DEFAULT_VISIBLE_LIMIT
        callbacks.onChange()
      },
    },
    {
      label: "Ready",
      value: counts.ready,
      tone: "good",
      active: state.readyOnly && (state.view === "tickets" || state.view === "board" || state.view === "table"),
      onClick: () => {
        ensureTaskListView()
        state.activeOnly = true
        state.readyOnly = !state.readyOnly
        state.visibleLimit = DEFAULT_VISIBLE_LIMIT
        callbacks.onChange()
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

/** Render Reqcoon-style grouped filter switches with live facet counts. */
export function renderFilterGroups(
  container: HTMLElement,
  allItems: readonly TaskOverviewItem[],
  counts: TaskOverviewCounts,
  state: FilterState,
  callbacks: SummaryCallbacks,
): void {
  container.replaceChildren()
  const nowMs = Date.now()
  const isSpecialStatusView =
    state.view === "chains" || state.view === "planned" || state.view === "closed" || state.view === "changes"

  const bump = (): void => {
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    callbacks.onChange()
  }

  const toggleStatus = (status: TaskStatus): void => {
    if (state.statuses.has(status)) {
      state.statuses.delete(status)
    } else {
      if (isTerminalTaskStatus(status)) state.activeOnly = false
      state.statuses.add(status)
    }
    bump()
  }

  if (!isSpecialStatusView) {
    const statusGroup = makeFilterGroup("Status & Scope")
    const activeCount = countMatching(allItems, state, { activeOnly: true, statuses: new Set() }, nowMs)
    statusGroup.options.appendChild(
      makeToggleChip("Active only", state.activeOnly, activeCount, "", () => {
        state.activeOnly = !state.activeOnly
        if (state.activeOnly) {
          for (const st of [...state.statuses]) {
            if (isTerminalTaskStatus(st)) state.statuses.delete(st)
          }
        }
        bump()
      }),
    )

    const statusChips: readonly (readonly [TaskStatus, string, string])[] = [
      ["backlog", "Backlog", ""],
      ["open", "Open", ""],
      ["ongoing", "Ongoing", "chip-stale"],
      ["blocked", "Blocked", "chip-drifted"],
      ["resolved", "Resolved", "chip-aligned"],
    ]
    for (const [status, label, extraClass] of statusChips) {
      const liveCount = countMatching(allItems, state, { activeOnly: false, statuses: new Set([status]) }, nowMs)
      statusGroup.options.appendChild(
        makeToggleChip(label, state.statuses.has(status), liveCount, extraClass, () => toggleStatus(status)),
      )
    }

    const otherSet = new Set<TaskStatus>(["declined", "dropped", "superseded"])
    const closedOtherCount = countMatching(allItems, state, { activeOnly: false, statuses: otherSet }, nowMs)
    if (closedOtherCount > 0 || hasClosedOtherSelected(state)) {
      statusGroup.options.appendChild(
        makeToggleChip("Closed other", hasClosedOtherSelected(state), closedOtherCount, "", () => {
          toggleClosedOther(state)
          bump()
        }),
      )
    }
    container.appendChild(statusGroup.fieldset)
  }

  const workGroup = makeFilterGroup(isSpecialStatusView ? "Scope & Signals" : "Work & Signals")
  const baseOverride: Partial<FilterState> = isSpecialStatusView
    ? { activeOnly: false, statuses: new Set() }
    : {}

  if (state.view !== "changes") {
    workGroup.options.appendChild(
      makeToggleChip(
        "Ready now",
        state.readyOnly,
        countMatching(allItems, state, { ...baseOverride, readyOnly: true }, nowMs),
        "chip-aligned",
        () => {
          state.readyOnly = !state.readyOnly
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Claimed",
        state.claimMode === "claimed",
        countMatching(allItems, state, { ...baseOverride, claimMode: "claimed" }, nowMs),
        "chip-stale",
        () => {
          state.claimMode = state.claimMode === "claimed" ? "" : "claimed"
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Unclaimed",
        state.claimMode === "unclaimed",
        countMatching(allItems, state, { ...baseOverride, claimMode: "unclaimed" }, nowMs),
        "",
        () => {
          state.claimMode = state.claimMode === "unclaimed" ? "" : "unclaimed"
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Has blockers",
        state.hasBlockersOnly,
        countMatching(allItems, state, { ...baseOverride, hasBlockersOnly: true }, nowMs),
        "chip-drifted",
        () => {
          state.hasBlockersOnly = !state.hasBlockersOnly
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Checks failing",
        state.checksFailingOnly,
        countMatching(allItems, state, { ...baseOverride, checksFailingOnly: true }, nowMs),
        "chip-drifted",
        () => {
          state.checksFailingOnly = !state.checksFailingOnly
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Has notes",
        state.hasNotesOnly,
        countMatching(allItems, state, { ...baseOverride, hasNotesOnly: true }, nowMs),
        "",
        () => {
          state.hasNotesOnly = !state.hasNotesOnly
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Batch only",
        state.batchMode === "batch",
        countMatching(allItems, state, { ...baseOverride, batchMode: "batch" }, nowMs),
        "",
        () => {
          state.batchMode = state.batchMode === "batch" ? "" : "batch"
          bump()
        },
      ),
    )
    workGroup.options.appendChild(
      makeToggleChip(
        "Manual only",
        state.batchMode === "manual",
        countMatching(allItems, state, { ...baseOverride, batchMode: "manual" }, nowMs),
        "",
        () => {
          state.batchMode = state.batchMode === "manual" ? "" : "manual"
          bump()
        },
      ),
    )
  }

  workGroup.options.appendChild(
    makeToggleChip(
      "Include audit-plans",
      state.includeAuditPlans,
      counts.auditPlansTotal,
      "chip-ai",
      callbacks.onToggleAuditPlans,
    ),
  )

  container.appendChild(workGroup.fieldset)
}
