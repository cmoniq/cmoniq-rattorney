import { el } from "./element.js"
import { DEFAULT_VISIBLE_LIMIT, type FilterState } from "./filters.js"
import type { EffectiveTaskStatus, TaskOverviewCounts, ViewMode } from "./types.js"
export { renderFilterGroups } from "./render-filter-groups.js"

export interface SummaryCallbacks {
  readonly onChange: () => void
  readonly onSwitchView: (view: ViewMode) => void
  readonly onToggleAuditPlans: () => void
  readonly localHost?: string
}

export interface AttentionBannerOptions {
  readonly liveNeedsAttention: number
  readonly humanHandoffCount: number
  readonly parkedConflicts: number
  readonly onOpenLiveAttention: () => void
  readonly onFilterNeedsHuman: () => void
  readonly onOpenBackend: () => void
}

interface KpiSpec {
  readonly label: string
  readonly value: number
  readonly tone?: string
  readonly active: boolean
  readonly onClick: () => void
}

/**
 * Render the compact auto-hiding attention banner on `Tasks` (`SRQ-RAT-212`).
 * Stays hidden when all attention counts are zero so calm state has zero warning chrome.
 */
export function renderAttentionBanner(container: HTMLElement, options: AttentionBannerOptions): void {
  container.replaceChildren()
  const { liveNeedsAttention, humanHandoffCount, parkedConflicts } = options
  if (liveNeedsAttention <= 0 && humanHandoffCount <= 0 && parkedConflicts <= 0) {
    container.hidden = true
    return
  }

  container.hidden = false
  container.dataset.tone = liveNeedsAttention > 0 || humanHandoffCount > 0 ? "bad" : "warn"

  const main = el("div", "attention-banner-main")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = liveNeedsAttention > 0 || humanHandoffCount > 0 ? "bad" : "warn"
  main.appendChild(dot)
  main.appendChild(el("strong", "lc-explain-label", "Needs attention"))
  container.appendChild(main)

  const actions = el("div", "attention-banner-actions")
  if (liveNeedsAttention > 0) {
    const btn = el(
      "button",
      "lc-button lc-button-small",
      `${liveNeedsAttention} live request${liveNeedsAttention === 1 ? "" : "s"} waiting`,
    )
    btn.type = "button"
    btn.dataset.action = "live-attention"
    btn.addEventListener("click", options.onOpenLiveAttention)
    actions.appendChild(btn)
  }
  if (humanHandoffCount > 0) {
    const btn = el(
      "button",
      "lc-button lc-button-small",
      `${humanHandoffCount} task${humanHandoffCount === 1 ? "" : "s"} handed to human`,
    )
    btn.type = "button"
    btn.dataset.action = "needs-human"
    btn.addEventListener("click", options.onFilterNeedsHuman)
    actions.appendChild(btn)
  }
  if (parkedConflicts > 0) {
    const btn = el(
      "button",
      "lc-button lc-button-small",
      `${parkedConflicts} parked sync conflict${parkedConflicts === 1 ? "" : "s"}`,
    )
    btn.type = "button"
    btn.dataset.action = "parked-conflicts"
    btn.addEventListener("click", options.onOpenBackend)
    actions.appendChild(btn)
  }
  container.appendChild(actions)
}

/** Render the top KPI summary strip with `Needs human` split out of `Blocked` (`SRQ-RAT-212`). */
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

  const humanHandoff = counts.humanHandoff ?? 0
  const eff = counts.byEffectiveStatus
  const otherBlocked = Math.max(0, eff.blocked - humanHandoff)

  const selectSingleEffectiveStatus = (status: EffectiveTaskStatus, excludeHuman = false): void => {
    ensureTaskListView()
    const alreadyOnly =
      state.effectiveStatuses.size === 1 &&
      state.effectiveStatuses.has(status) &&
      state.statuses.size === 0 &&
      !state.readyOnly &&
      state.handoffTo === "" &&
      state.excludeHumanHandoff === excludeHuman
    state.statuses.clear()
    state.effectiveStatuses.clear()
    state.readyOnly = false
    state.handoffTo = ""
    state.excludeHumanHandoff = false
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    if (alreadyOnly) {
      state.activeOnly = true
    } else {
      state.activeOnly = status !== "closed"
      state.effectiveStatuses.add(status)
      state.excludeHumanHandoff = excludeHuman
    }
    callbacks.onChange()
  }

  const selectNeedsHuman = (): void => {
    ensureTaskListView()
    const alreadyOnly =
      state.effectiveStatuses.size === 1 &&
      state.effectiveStatuses.has("blocked") &&
      state.statuses.size === 0 &&
      !state.readyOnly &&
      state.handoffTo === "human" &&
      !state.excludeHumanHandoff
    state.statuses.clear()
    state.effectiveStatuses.clear()
    state.readyOnly = false
    state.excludeHumanHandoff = false
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    if (alreadyOnly) {
      state.activeOnly = true
      state.handoffTo = ""
    } else {
      state.activeOnly = true
      state.effectiveStatuses.add("blocked")
      state.handoffTo = "human"
    }
    callbacks.onChange()
  }

  const needsHumanActive =
    state.effectiveStatuses.size === 1 &&
    state.effectiveStatuses.has("blocked") &&
    state.handoffTo === "human" &&
    !state.excludeHumanHandoff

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
        state.batchMode === "" &&
        state.handoffTo === "" &&
        !state.excludeHumanHandoff,
      onClick: () => {
        ensureTaskListView()
        state.activeOnly = true
        state.statuses.clear()
        state.effectiveStatuses.clear()
        state.readyOnly = false
        state.claimMode = ""
        state.batchMode = ""
        state.handoffTo = ""
        state.excludeHumanHandoff = false
        state.visibleLimit = DEFAULT_VISIBLE_LIMIT
        callbacks.onChange()
      },
    },
    ...(humanHandoff > 0 || needsHumanActive
      ? [
          {
            label: "Needs human",
            value: humanHandoff,
            tone: humanHandoff > 0 ? "bad" : undefined,
            active: needsHumanActive,
            onClick: selectNeedsHuman,
          },
        ]
      : []),
    {
      label: "Blocked",
      value: otherBlocked,
      tone: otherBlocked > 0 ? "bad" : undefined,
      active:
        state.effectiveStatuses.size === 1 &&
        state.effectiveStatuses.has("blocked") &&
        state.handoffTo === "" &&
        (humanHandoff === 0 || state.excludeHumanHandoff),
      onClick: () => selectSingleEffectiveStatus("blocked", humanHandoff > 0),
    },
    {
      label: "Ongoing",
      value: eff.ongoing,
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("ongoing"),
      onClick: () => selectSingleEffectiveStatus("ongoing"),
    },
    {
      label: "Open",
      value: eff.open,
      active: state.effectiveStatuses.size === 1 && state.effectiveStatuses.has("open"),
      onClick: () => selectSingleEffectiveStatus("open"),
    },
    {
      label: "Waiting",
      value: eff.waiting,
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
