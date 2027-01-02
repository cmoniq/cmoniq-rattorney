import { el, toneForEffectiveStatus } from "./element.js"
import { DEFAULT_VISIBLE_LIMIT, effectiveStatusOf, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import {
  groupTasksByProject,
  setAllProjectsCollapsed,
  sliceGroupedTasks,
  toneForTaskProjectGroup,
} from "./project-groups.js"
import { groupTasksByTag } from "./tag-groups.js"
import {
  makeExpandCollapseButton,
  makeProjectFoldCard,
  makeTaskGroupTally,
  syncExpandCollapseButton,
  syncFoldCardsOpenState,
} from "./render-project-group.js"
import { isPassiveOngoingBlockedTask } from "./render-overview-card-parts.js"
import { makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import { renderTaskTicket } from "./render-ticket.js"
import { makeStructureIcon } from "./structure-icons.js"
import type { OngoingExecutionLookup } from "./task-state-presentation.js"
import type { EffectiveTaskStatus, TaskOverviewItem } from "./types.js"

/** Determine whether a folded canonical status section (`Waiting` or `Backlog`) should auto-expand (`SRQ-RAT-212`). */
export function shouldAutoExpandStatusFold(status: "waiting" | "backlog", state: FilterState): boolean {
  if (state.query.trim() || state.handoffTo || state.host || state.readyOnly) return true
  if (status === "waiting") {
    return state.effectiveStatuses.has("waiting") || (state.hasBlockersOnly && state.effectiveStatuses.size === 0)
  }
  return state.effectiveStatuses.has("backlog") || state.statuses.has("backlog")
}

interface CanonicalSectionSpec {
  readonly key: "needs-human" | "blocked" | "ongoing" | "open"
  readonly title: string
  readonly tone: string
  readonly items: readonly TaskOverviewItem[]
}

function makeFoldedStatusCard(
  status: "waiting" | "backlog",
  title: string,
  subtitle: string,
  items: readonly TaskOverviewItem[],
  state: FilterState,
  nowMs: number,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onChange: () => void
    readonly launcher?: TaskLaunchController
    readonly executionContext?: OngoingExecutionLookup
  },
): HTMLDetailsElement {
  const isWaiting = status === "waiting"
  const fold = el("details", `${isWaiting ? "lc-rat-passive" : "lc-rat-stale"} task-status-fold`)
  fold.dataset.statusFold = status
  fold.open = shouldAutoExpandStatusFold(status, state)

  const summary = el("summary", isWaiting ? "lc-rat-passive-summary" : "lc-rat-stale-summary")
  const left = el("span", isWaiting ? "chip-row" : "lc-rat-stale-lead")
  left.appendChild(makeStructureIcon(isWaiting ? "chevron" : "queue"))
  left.appendChild(el("strong", "", title))
  const count = el("span", "lc-count", String(items.length))
  left.appendChild(count)
  left.appendChild(el("span", "lc-small-print", subtitle))
  summary.appendChild(left)
  fold.appendChild(summary)

  const body = el("div", isWaiting ? "lc-rat-passive-body" : "lc-rat-stale-body")
  const grid = el("div", "ticket-grid")
  const visible = items.slice(0, state.visibleLimit)
  for (const item of visible) {
    grid.appendChild(
      renderTaskTicket(item, {
        selectedTaskId: state.selectedTaskId,
        nowMs,
        launcher: callbacks.launcher,
        ...(callbacks.executionContext ? { executionContext: callbacks.executionContext } : {}),
        onSelectTask: callbacks.onSelectTask,
      }),
    )
  }
  body.appendChild(grid)
  if (items.length > visible.length) {
    const moreRow = el("div", "chip-row")
    moreRow.appendChild(
      el("span", "lc-small-print", `Showing ${visible.length} of ${items.length} ${title.toLowerCase()} tasks.`),
    )
    const showAllBtn = el("button", "lc-text-button", `Show all ${items.length}`)
    showAllBtn.type = "button"
    showAllBtn.addEventListener("click", () => {
      state.visibleLimit = Math.max(state.visibleLimit, items.length)
      callbacks.onChange()
    })
    moreRow.appendChild(showAllBtn)
    body.appendChild(moreRow)
  }
  fold.appendChild(body)
  return fold
}

/** Render pagination controls ("Show 60 more" / "Show all") when a task list exceeds `visibleLimit`. */
export function renderPaginationBar(
  container: HTMLElement,
  shownCount: number,
  totalCount: number,
  label: string,
  state: FilterState,
  onChange: () => void,
  extraNote?: string,
): void {
  container.replaceChildren()
  if (totalCount <= shownCount) {
    container.hidden = true
    return
  }
  container.hidden = false
  const remaining = totalCount - shownCount
  const summary = extraNote
    ? `Showing ${shownCount} of ${totalCount} ${label} (${extraNote})`
    : `Showing ${shownCount} of ${totalCount} ${label}`
  container.appendChild(el("span", "lc-small-print", summary))

  const actions = el("div", "chip-row")
  const moreBtn = el(
    "button",
    "lc-button lc-button-small",
    `Show ${Math.min(DEFAULT_VISIBLE_LIMIT, remaining)} more`,
  )
  moreBtn.type = "button"
  moreBtn.addEventListener("click", () => {
    state.visibleLimit += DEFAULT_VISIBLE_LIMIT
    onChange()
  })
  actions.appendChild(moreBtn)

  const allBtn = el("button", "lc-text-button", `Show all ${totalCount}`)
  allBtn.type = "button"
  allBtn.addEventListener("click", () => {
    state.visibleLimit = totalCount
    onChange()
  })
  actions.appendChild(allBtn)
  container.appendChild(actions)
}

/**
 * Render the paginated Tickets view (`SRQ-RAT-212`).
 * Default `status` sort + `activeOnly` organizes cards by canonical `effectiveStatus` with
 * `Needs human`, `Blocked`, `Ongoing`, and `Open` expanded and `Waiting` / `Backlog` folded.
 */
export function renderTicketsGrid(
  ticketsView: HTMLElement,
  gridContainer: HTMLElement,
  groupActionsContainer: HTMLElement,
  pagerContainer: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onChange: () => void
    readonly launcher?: TaskLaunchController
    readonly executionContext?: OngoingExecutionLookup
  },
): { readonly groupCount?: number; readonly projectCount?: number } {
  gridContainer.replaceChildren()
  groupActionsContainer.replaceChildren()
  const nowMs = Date.now()

  if (state.groupBy !== "project" && state.groupBy !== "tag") {
    ticketsView.classList.remove("is-grouped-projects")
    groupActionsContainer.hidden = true

    const useCanonicalSections = state.sort === "status" && state.activeOnly
    if (!useCanonicalSections) {
      gridContainer.className = "ticket-grid"
      const visible = tasks.slice(0, state.visibleLimit)
      for (const item of visible) {
        gridContainer.appendChild(
          renderTaskTicket(item, {
            selectedTaskId: state.selectedTaskId,
            nowMs,
            launcher: callbacks.launcher,
            onSelectTask: callbacks.onSelectTask,
          }),
        )
      }
      renderPaginationBar(pagerContainer, visible.length, tasks.length, "tasks", state, callbacks.onChange)
      return {}
    }

    gridContainer.className = "status-sections-stack"
    const needsHuman: TaskOverviewItem[] = []
    const blocked: TaskOverviewItem[] = []
    const ongoing: TaskOverviewItem[] = []
    const open: TaskOverviewItem[] = []
    const waiting: TaskOverviewItem[] = []
    const backlog: TaskOverviewItem[] = []

    for (const item of tasks) {
      const eff: EffectiveTaskStatus = effectiveStatusOf(item)
      if (eff === "blocked") {
        if (item.holdReasons.includes("human-handoff")) needsHuman.push(item)
        else if (isPassiveOngoingBlockedTask(item)) waiting.push(item)
        else blocked.push(item)
      } else if (eff === "ongoing") {
        ongoing.push(item)
      } else if (eff === "open") {
        open.push(item)
      } else if (eff === "waiting") {
        waiting.push(item)
      } else if (eff === "backlog") {
        backlog.push(item)
      }
    }

    const expandedSpecs: readonly CanonicalSectionSpec[] = [
      { key: "needs-human", title: "Needs human", tone: "bad", items: needsHuman },
      { key: "blocked", title: "Blocked", tone: "bad", items: blocked },
      { key: "ongoing", title: "Ongoing", tone: "warn", items: ongoing },
      { key: "open", title: "Ready to start", tone: "open", items: open },
    ]

    const expandedTotal = needsHuman.length + blocked.length + ongoing.length + open.length
    let remainingBudget = state.visibleLimit
    let expandedShown = 0

    for (const spec of expandedSpecs) {
      if (spec.items.length === 0 || remainingBudget <= 0) continue
      const slice = spec.items.slice(0, remainingBudget)
      remainingBudget -= slice.length
      expandedShown += slice.length

      const isUrgent = spec.tone === "bad"
      const section = el("section", "overview-column-group task-status-section")
      section.dataset.statusSection = spec.key
      section.setAttribute("aria-label", `${spec.title} tasks`)

      section.appendChild(
        makeOverviewSectionHead({
          title: spec.title,
          count: spec.items.length,
          ...(isUrgent ? { countTone: "bad" } : {}),
        }),
      )

      const grid = el("div", "ticket-grid")
      for (const item of slice) {
        grid.appendChild(
          renderTaskTicket(item, {
            selectedTaskId: state.selectedTaskId,
            nowMs,
            launcher: callbacks.launcher,
            onSelectTask: callbacks.onSelectTask,
          }),
        )
      }
      section.appendChild(grid)
      gridContainer.appendChild(section)
    }

    const explicitlyFilteringQueued =
      state.effectiveStatuses.has("waiting") ||
      state.effectiveStatuses.has("backlog") ||
      state.statuses.has("backlog")
    if (expandedTotal === 0 && (waiting.length > 0 || backlog.length > 0) && !explicitlyFilteringQueued) {
      const calm = el("div", "lc-rat-calm")
      const lead = el("span", "chip-row")
      const dot = el("span", "lc-dot")
      dot.setAttribute("aria-hidden", "true")
      dot.dataset.tone = "good"
      lead.appendChild(dot)
      lead.appendChild(el("strong", "", "All clear right now"))
      calm.appendChild(lead)
      calm.appendChild(
        el(
          "span",
          "lc-small-print",
          "No tasks need human action, are blocked, ongoing, or open — scheduled and parked work is folded below.",
        ),
      )
      gridContainer.appendChild(calm)
    }

    if (expandedShown > 0 && (waiting.length > 0 || backlog.length > 0)) {
      gridContainer.appendChild(el("div", "lc-section-head is-copper", "No action needed & backlog"))
    }
    if (waiting.length > 0) {
      gridContainer.appendChild(
        makeFoldedStatusCard(
          "waiting",
          "Scheduled & waiting",
          "Waiting on running tasks, quota windows, or scheduled handoffs — no action needed",
          waiting,
          state,
          nowMs,
          callbacks,
        ),
      )
    }
    if (backlog.length > 0) {
      gridContainer.appendChild(
        makeFoldedStatusCard(
          "backlog",
          "Backlog",
          "Unscheduled ideas and wake-up triggers",
          backlog,
          state,
          nowMs,
          callbacks,
        ),
      )
    }

    renderPaginationBar(pagerContainer, expandedShown, expandedTotal, "active tasks", state, callbacks.onChange)
    return {}
  }

  ticketsView.classList.add("is-grouped-projects")
  gridContainer.className = "project-groups-stack"

  const byTag = state.groupBy === "tag"
  const collapsedSet = byTag ? state.collapsedTags : state.collapsedProjects
  const groupNoun = byTag ? "tag" : "project"
  const allGroups = byTag ? groupTasksByTag(tasks, state.sort, "tasks") : groupTasksByProject(tasks, state.sort, "tasks")
  const sliced = sliceGroupedTasks(allGroups, state.visibleLimit)
  const visibleGroups = sliced.groups.map((entry) => entry.group.project)

  let toggleAllBtn: HTMLButtonElement | undefined
  if (visibleGroups.length > 1) {
    toggleAllBtn = makeExpandCollapseButton(visibleGroups, collapsedSet, (shouldCollapse) => {
      setAllProjectsCollapsed(visibleGroups, collapsedSet, shouldCollapse)
      syncFoldCardsOpenState(gridContainer, collapsedSet)
      if (toggleAllBtn !== undefined) {
        syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
      }
    })
    groupActionsContainer.appendChild(toggleAllBtn)
    groupActionsContainer.hidden = false
  } else {
    groupActionsContainer.hidden = true
  }

  for (const { group, visibleTasks, totalInGroup } of sliced.groups) {
    const body = el("div", "project-group-content")
    const grid = el("div", "ticket-grid")
    for (const item of visibleTasks) {
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          launcher: callbacks.launcher,
          onSelectTask: callbacks.onSelectTask,
        }),
      )
    }
    body.appendChild(grid)
    if (visibleTasks.length < totalInGroup) {
      body.appendChild(
        el(
          "p",
          "lc-small-print",
          `Showing ${visibleTasks.length} of ${totalInGroup} tasks in ${group.project} — use "Show more" below.`,
        ),
      )
    }

    const countLabel = visibleTasks.length < totalInGroup ? `${visibleTasks.length}/${totalInGroup}` : String(totalInGroup)
    gridContainer.appendChild(
      makeProjectFoldCard({
        project: group.project,
        headingTag: "h3",
        countLabel,
        tone: toneForTaskProjectGroup(group, "tasks"),
        tally: makeTaskGroupTally(group, "tasks"),
        isCollapsed: collapsedSet.has(group.project),
        body,
        onToggle: (collapsed) => {
          if (collapsed) collapsedSet.add(group.project)
          else collapsedSet.delete(group.project)
          if (toggleAllBtn !== undefined) {
            syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
          }
        },
      }),
    )
  }

  const extraNote =
    sliced.hiddenGroupsCount > 0
      ? `${sliced.hiddenGroupsCount} more ${groupNoun}${sliced.hiddenGroupsCount === 1 ? "" : "s"} hidden`
      : undefined
  renderPaginationBar(pagerContainer, sliced.shownCount, sliced.totalCount, "tasks", state, callbacks.onChange, extraNote)
  return { groupCount: allGroups.length, projectCount: allGroups.length }
}
