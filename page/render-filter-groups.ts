import { el } from "./element.js"
import {
  DEFAULT_VISIBLE_LIMIT,
  hasClosedOtherSelected,
  isTerminalTaskStatus,
  matchesTaskFilter,
  toggleClosedOther,
  type FilterState,
} from "./filters.js"
import type { SummaryCallbacks } from "./render-summary.js"
import type { EffectiveTaskStatus, TaskOverviewCounts, TaskOverviewItem, TaskStatus } from "./types.js"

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

  const toggleEffectiveStatus = (status: EffectiveTaskStatus): void => {
    state.excludeHumanHandoff = false
    if (state.effectiveStatuses.has(status)) {
      state.effectiveStatuses.delete(status)
    } else {
      if (status === "closed") state.activeOnly = false
      state.effectiveStatuses.add(status)
    }
    bump()
  }

  const toggleStatus = (status: TaskStatus): void => {
    state.excludeHumanHandoff = false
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
    const activeCount = countMatching(
      allItems,
      state,
      { activeOnly: true, statuses: new Set(), effectiveStatuses: new Set() },
      nowMs,
    )
    statusGroup.options.appendChild(
      makeToggleChip("Active only", state.activeOnly, activeCount, "", () => {
        state.excludeHumanHandoff = false
        state.activeOnly = !state.activeOnly
        if (state.activeOnly) {
          for (const st of [...state.statuses]) {
            if (isTerminalTaskStatus(st)) state.statuses.delete(st)
          }
          state.effectiveStatuses.delete("closed")
        }
        bump()
      }),
    )

    const effectiveChips: readonly (readonly [EffectiveTaskStatus, string, string])[] = [
      ["blocked", "Blocked", "chip-drifted"],
      ["ongoing", "Ongoing", "chip-stale"],
      ["open", "Open", "chip-aligned"],
      ["waiting", "Waiting", ""],
      ["backlog", "Backlog", ""],
    ]
    for (const [status, label, extraClass] of effectiveChips) {
      const liveCount = countMatching(
        allItems,
        state,
        { activeOnly: false, statuses: new Set(), effectiveStatuses: new Set([status]) },
        nowMs,
      )
      statusGroup.options.appendChild(
        makeToggleChip(label, state.effectiveStatuses.has(status), liveCount, extraClass, () =>
          toggleEffectiveStatus(status),
        ),
      )
    }

    const resolvedCount = countMatching(
      allItems,
      state,
      { activeOnly: false, statuses: new Set<TaskStatus>(["resolved"]), effectiveStatuses: new Set() },
      nowMs,
    )
    statusGroup.options.appendChild(
      makeToggleChip("Resolved", state.statuses.has("resolved"), resolvedCount, "chip-aligned", () =>
        toggleStatus("resolved"),
      ),
    )

    const otherSet = new Set<TaskStatus>(["declined", "dropped", "superseded"])
    const closedOtherCount = countMatching(
      allItems,
      state,
      { activeOnly: false, statuses: otherSet, effectiveStatuses: new Set() },
      nowMs,
    )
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
    ? { activeOnly: false, statuses: new Set(), effectiveStatuses: new Set() }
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

  if (state.view !== "changes") {
    const handoffGroup = makeFilterGroup("Handoff & Host")
    handoffGroup.options.appendChild(
      makeToggleChip(
        "Needs human",
        state.handoffTo === "human",
        countMatching(allItems, state, { ...baseOverride, handoffTo: "human", excludeHumanHandoff: false }, nowMs),
        "chip-drifted",
        () => {
          state.excludeHumanHandoff = false
          state.handoffTo = state.handoffTo === "human" ? "" : "human"
          bump()
        },
      ),
    )
    handoffGroup.options.appendChild(
      makeToggleChip(
        "Agent handoff",
        state.handoffTo === "agent",
        countMatching(allItems, state, { ...baseOverride, handoffTo: "agent", excludeHumanHandoff: false }, nowMs),
        "chip-stale",
        () => {
          state.excludeHumanHandoff = false
          state.handoffTo = state.handoffTo === "agent" ? "" : "agent"
          bump()
        },
      ),
    )
    handoffGroup.options.appendChild(
      makeToggleChip(
        "Has handoff",
        state.handoffTo === "any",
        countMatching(allItems, state, { ...baseOverride, handoffTo: "any", excludeHumanHandoff: false }, nowMs),
        "",
        () => {
          state.excludeHumanHandoff = false
          state.handoffTo = state.handoffTo === "any" ? "" : "any"
          bump()
        },
      ),
    )
    const localHost = callbacks.localHost?.trim()
    if (localHost) {
      handoffGroup.options.appendChild(
        makeToggleChip(
          `This host (${localHost})`,
          state.host === localHost,
          countMatching(allItems, state, { ...baseOverride, host: localHost }, nowMs),
          "chip-aligned",
          () => {
            state.host = state.host === localHost ? "" : localHost
            bump()
          },
        ),
      )
    }
    container.appendChild(handoffGroup.fieldset)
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
