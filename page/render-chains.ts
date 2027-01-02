import { buildChainGroups, computeDependencyStages, matchesChainFilter, type ChainGroup } from "./chain-graph.js"
import { el, makeEmptyIcon, makeMetaChip } from "./element.js"
import { effectiveStatusOf, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import { renderSpecialChainCard } from "./render-special-chains.js"
import { renderTaskTicket } from "./render-ticket.js"
import { getSpecialChainSpec } from "./special-chains.js"
import type { ChainFilterMode, TaskOverviewItem } from "./types.js"

const CHAINS_PAGE_SIZE = 20

const CHAIN_FILTER_CHOICES: readonly (readonly [ChainFilterMode, string])[] = [
  ["active", "Active"],
  ["feature", "Feature chains"],
  ["special", "Special queues"],
  ["blocked", "With blockers"],
  ["completed", "Completed"],
  ["all", "All"],
]

function makeSummaryCue(label: string, tone?: string): HTMLElement {
  const item = el("span", "lc-cue-item")
  if (tone) {
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.tone = tone
    item.appendChild(dot)
  }
  item.appendChild(el("span", "", label))
  return item
}

function predecessorChip(
  item: TaskOverviewItem,
  allById: ReadonlyMap<string, TaskOverviewItem>,
): { readonly label: string; readonly text: string; readonly tone: string } | undefined {
  if (item.blockedBy.length === 0) return undefined
  const labels = item.blockedBy.slice(0, 2).map((id) => allById.get(id)?.shortId ?? id.slice(0, 10))
  const suffix = item.blockedBy.length > 2 ? ` +${item.blockedBy.length - 2}` : ""
  return {
    label: "After",
    text: `${labels.join(", ")}${suffix}`,
    tone: item.unresolvedBlockersCount > 0 ? "bad" : "good",
  }
}

function renderChainCard(
  group: ChainGroup,
  allById: ReadonlyMap<string, TaskOverviewItem>,
  state: FilterState,
  nowMs: number,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onFilterChainInTickets: (chainName: string) => void
    readonly launcher?: TaskLaunchController
  },
): HTMLElement {
  const panel = el("section", "lc-panel chain-card")
  panel.setAttribute("aria-label", `Task chain ${group.name}`)

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  const dot = el("span", "lc-dot")
  dot.dataset.tone =
    group.activeCount === 0 ? "good" : group.stuckCount > 0 ? "bad" : group.ongoingCount > 0 ? "warn" : "open"
  left.appendChild(dot)
  left.appendChild(el("h2", "", group.name))
  const count = el("span", "lc-count", `${group.resolvedCount}/${group.tasks.length}`)
  count.dataset.tone = group.activeCount === 0 ? "good" : group.stuckCount > 0 ? "bad" : "open"
  left.appendChild(count)
  if (!group.isNamed) left.appendChild(makeMetaChip("Unnamed dependencies", "other"))
  for (const proj of group.projects.slice(0, 3)) {
    const badge = el("span", "lc-kind-badge is-quiet", proj)
    badge.dataset.kind = "system"
    left.appendChild(badge)
  }
  if (group.projects.length > 3) left.appendChild(makeMetaChip(`+${group.projects.length - 3} projects`))
  head.appendChild(left)

  const right = el("div", "chip-row")
  const tally = el("div", "lc-tally")
  if (group.readyCount > 0) {
    const s = el("span", "", `${group.readyCount} ready`)
    s.dataset.tone = "good"
    tally.appendChild(s)
  }
  if (group.ongoingCount > 0) {
    const s = el("span", "", `${group.ongoingCount} ongoing`)
    s.dataset.tone = "warn"
    tally.appendChild(s)
  }
  if (group.blockedCount > 0) {
    const s = el("span", "", `${group.blockedCount} blocked`)
    s.dataset.tone = "bad"
    tally.appendChild(s)
  }
  if (group.resolvedCount > 0) {
    const s = el("span", "", `${group.resolvedCount} resolved`)
    s.dataset.tone = "good"
    tally.appendChild(s)
  }
  const otherClosed = group.terminalCount - group.resolvedCount
  if (otherClosed > 0) tally.appendChild(el("span", "", `${otherClosed} closed`))
  right.appendChild(tally)

  if (group.isNamed) {
    const openTicketsBtn = el("button", "lc-text-button", "Filter in Tasks")
    openTicketsBtn.type = "button"
    openTicketsBtn.addEventListener("click", () => callbacks.onFilterChainInTickets(group.name))
    right.appendChild(openTicketsBtn)
  }
  head.appendChild(right)
  panel.appendChild(head)

  const body = el("div", "lc-panel-body chain-body")
  const { stages, hasInternalEdges } = computeDependencyStages(group.tasks)
  const pct = group.tasks.length > 0 ? Math.round((group.terminalCount / group.tasks.length) * 100) : 0

  const progressRow = el("div", "chain-progress-row")
  const progress = el("div", "lc-progress")
  progress.dataset.tone = group.activeCount === 0 ? "good" : group.stuckCount > 0 ? "bad" : "accent"
  const fill = el("span")
  fill.style.width = `${pct}%`
  progress.appendChild(fill)
  progressRow.appendChild(progress)
  const stageDesc = hasInternalEdges
    ? `${pct}% complete · ${stages.length} dependency stage${stages.length === 1 ? "" : "s"}`
    : `${pct}% complete · parallel (no internal blockers)`
  progressRow.appendChild(el("span", "lc-small-print chain-progress-label", stageDesc))
  body.appendChild(progressRow)

  const stageStack = el("div", "chain-stages")
  stages.forEach((stageTasks, idx) => {
    const stageWrap = el("div", "chain-stage")
    if (hasInternalEdges) {
      const stageHead = el("div", "chain-stage-head")
      stageHead.appendChild(el("span", "lc-group-label", `Stage ${idx + 1}`))
      const doneInStage = stageTasks.filter((t) => effectiveStatusOf(t) === "closed").length
      const readyInStage = stageTasks.filter((t) => effectiveStatusOf(t) === "open").length
      const stageTally = el("div", "lc-tally")
      stageTally.appendChild(el("span", "", `${doneInStage}/${stageTasks.length} done`))
      if (readyInStage > 0) {
        const readySpan = el("span", "", `${readyInStage} ready`)
        readySpan.dataset.tone = "good"
        stageTally.appendChild(readySpan)
      }
      stageHead.appendChild(stageTally)
      stageWrap.appendChild(stageHead)
    }

    const grid = el("div", "ticket-grid")
    for (const item of stageTasks) {
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          extraChip: predecessorChip(item, allById),
          hideChainChip: group.isNamed,
          onSelectTask: callbacks.onSelectTask,
          launcher: callbacks.launcher,
        }),
      )
    }
    stageWrap.appendChild(grid)
    stageStack.appendChild(stageWrap)

    if (hasInternalEdges && idx < stages.length - 1) {
      const conn = el("div", "chain-connector")
      conn.appendChild(makeMetaChip(`↓ unblocks Stage ${idx + 2}`, "open"))
      stageStack.appendChild(conn)
    }
  })

  body.appendChild(stageStack)
  panel.appendChild(body)
  return panel
}

/** Render the dedicated Task Chains view with progress bars, topological dependency stages, and IDE launch actions. */
export function renderChainsView(
  container: HTMLElement,
  scopedTasks: readonly TaskOverviewItem[],
  allTasks: readonly TaskOverviewItem[],
  state: FilterState,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onChange: () => void
    readonly onFilterChainInTickets: (chainName: string) => void
    readonly launcher?: TaskLaunchController
  },
): void {
  container.replaceChildren()
  const nowMs = Date.now()
  const allById = new Map(allTasks.map((task) => [task.id, task]))
  const allGroups = buildChainGroups(scopedTasks)

  const activeGroups = allGroups.filter((g) => g.activeCount > 0)
  const featureGroups = allGroups.filter((g) => !g.specialKind)
  const featureActive = activeGroups.filter((g) => !g.specialKind)
  const specialGroups = allGroups.filter((g) => Boolean(g.specialKind))
  const blockedGroups = allGroups.filter((g) => matchesChainFilter(g, "blocked"))
  const completedGroups = allGroups.filter((g) => g.activeCount === 0)
  const readyAcrossActive = activeGroups.reduce((acc, g) => acc + g.readyCount, 0)

  const summary = el("section", "lc-cue-strip is-quiet")
  summary.setAttribute("aria-label", "Task chains summary")
  const cueRow = el("div", "chip-row")
  cueRow.appendChild(makeSummaryCue(`${featureActive.length} active feature chain${featureActive.length === 1 ? "" : "s"} (${featureGroups.length} total)`, "open"))
  if (specialGroups.length > 0) {
    cueRow.appendChild(makeSummaryCue(`${specialGroups.length} special queue${specialGroups.length === 1 ? "" : "s"}`, "accent"))
  }
  cueRow.appendChild(makeSummaryCue(`${readyAcrossActive} ready next`, readyAcrossActive > 0 ? "good" : undefined))
  if (blockedGroups.length > 0) {
    cueRow.appendChild(makeSummaryCue(`${blockedGroups.length} with blockers`, "bad"))
  }
  summary.appendChild(cueRow)
  container.appendChild(summary)

  const toolbar = el("div", "analytics-toolbar")
  const pills = el("div", "chip-row")
  const countByMode: Record<ChainFilterMode, number> = {
    active: activeGroups.length,
    feature: featureActive.length,
    special: specialGroups.length,
    blocked: blockedGroups.length,
    completed: completedGroups.length,
    all: allGroups.length,
  }
  for (const [mode, label] of CHAIN_FILTER_CHOICES) {
    const btn = el("button", "lc-choice-pill")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(state.chainFilter === mode))
    btn.appendChild(document.createTextNode(`${label} `))
    btn.appendChild(el("span", "lc-mono", String(countByMode[mode])))
    btn.addEventListener("click", () => {
      state.chainFilter = mode
      state.chainLimit = CHAINS_PAGE_SIZE
      callbacks.onChange()
    })
    pills.appendChild(btn)
  }
  toolbar.appendChild(pills)
  container.appendChild(toolbar)

  const matching = allGroups.filter((g) => matchesChainFilter(g, state.chainFilter))
  if (matching.length === 0) {
    const empty = el("section", "lc-empty-state")
    empty.appendChild(makeEmptyIcon())
    empty.appendChild(el("h2", "", "No task chains match this view"))
    empty.appendChild(
      el(
        "p",
        "lc-small-print",
        allGroups.length > 0
          ? `${allGroups.length} chain(s) exist under the current scope filters. Switch to "All chains" to inspect completed chains.`
          : "No tasks belong to a named chain or multi-task dependency cluster under the current filters.",
      ),
    )
    if (state.chainFilter !== "all" && allGroups.length > 0) {
      const showAll = el("button", "lc-button", "Show all chains")
      showAll.type = "button"
      showAll.addEventListener("click", () => {
        state.chainFilter = "all"
        callbacks.onChange()
      })
      empty.appendChild(showAll)
    }
    container.appendChild(empty)
    return
  }

  const visible = matching.slice(0, state.chainLimit)
  const visibleFeature = visible.filter((g) => !g.specialKind)
  const visibleSpecial = visible.filter((g) => Boolean(g.specialKind))
  const showSectionHeads = visibleFeature.length > 0 && visibleSpecial.length > 0

  if (showSectionHeads) {
    container.appendChild(makeOverviewSectionHead({ title: "Feature chains", count: visibleFeature.length }))
  }
  for (const group of visibleFeature) {
    container.appendChild(renderChainCard(group, allById, state, nowMs, callbacks))
  }

  if (showSectionHeads) {
    container.appendChild(makeOverviewSectionHead({ title: "Special queues", count: visibleSpecial.length }))
  }
  for (const group of visibleSpecial) {
    const spec = getSpecialChainSpec(group.specialKind)
    if (spec) container.appendChild(renderSpecialChainCard(group, spec, state, nowMs, callbacks))
    else container.appendChild(renderChainCard(group, allById, state, nowMs, callbacks))
  }

  if (matching.length > visible.length) {
    const remaining = matching.length - visible.length
    const pager = el("div", "pagination-bar")
    pager.appendChild(el("span", "lc-small-print", `Showing ${visible.length} of ${matching.length} chains`))
    const actions = el("div", "chip-row")
    const moreBtn = el("button", "lc-button lc-button-small", `Show ${Math.min(CHAINS_PAGE_SIZE, remaining)} more`)
    moreBtn.type = "button"
    moreBtn.addEventListener("click", () => {
      state.chainLimit += CHAINS_PAGE_SIZE
      callbacks.onChange()
    })
    actions.appendChild(moreBtn)
    const allBtn = el("button", "lc-text-button", `Show all ${matching.length}`)
    allBtn.type = "button"
    allBtn.addEventListener("click", () => {
      state.chainLimit = matching.length
      callbacks.onChange()
    })
    actions.appendChild(allBtn)
    pager.appendChild(actions)
    container.appendChild(pager)
  }
}
