import { el, toneForEffectiveStatus } from "./element.js"
import { effectiveStatusOf, isTerminalTaskStatus, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import {
  groupTasksByProject,
  setAllProjectsCollapsed,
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
import { renderTaskTicket } from "./render-ticket.js"
import { shouldAutoExpandStatusFold } from "./render-tickets-view.js"
import type { EffectiveTaskStatus, TaskOverviewItem } from "./types.js"

const ACTIVE_LANES: readonly (readonly [Exclude<EffectiveTaskStatus, "closed">, string])[] = [
  ["blocked", "Blocked"],
  ["ongoing", "Ongoing"],
  ["open", "Open"],
  ["waiting", "Waiting"],
  ["backlog", "Backlog"],
]

const PRIMARY_BOARD_LANES: readonly (readonly ["blocked" | "ongoing" | "open", string])[] = [
  ["blocked", "Blocked"],
  ["ongoing", "Ongoing"],
  ["open", "Open"],
]

const FOLDED_BOARD_LANES: readonly (readonly ["waiting" | "backlog", string, string])[] = [
  ["waiting", "Waiting", "Predecessors, quota windows, or future handoffs"],
  ["backlog", "Backlog", "Parked backlog and wake-up triggers"],
]

function renderTerminalSection(
  terminalFold: HTMLDetailsElement,
  terminalSummary: HTMLElement,
  terminalGrid: HTMLElement,
  terminalTasks: readonly TaskOverviewItem[],
  state: FilterState,
  nowMs: number,
  onSelectTask: (taskId: string) => void,
  forceOpen = false,
): void {
  terminalGrid.replaceChildren()
  if (terminalTasks.length === 0) {
    terminalFold.hidden = true
    return
  }

  terminalFold.hidden = false
  const visibleTerminal = terminalTasks.slice(0, state.visibleLimit)
  terminalSummary.textContent =
    terminalTasks.length > visibleTerminal.length
      ? `Closed tasks (showing ${visibleTerminal.length} of ${terminalTasks.length} — open Closed view for full history)`
      : `Closed tasks (${terminalTasks.length} resolved / closed)`

  const explicitlyFilteringTerminal =
    [...state.statuses].some((status) => isTerminalTaskStatus(status)) || state.effectiveStatuses.has("closed")
  if (explicitlyFilteringTerminal || forceOpen) terminalFold.open = true

  if (state.groupBy === "project" || state.groupBy === "tag") {
    const terminalGroups =
      state.groupBy === "tag"
        ? groupTasksByTag(visibleTerminal, state.sort, "closed")
        : groupTasksByProject(visibleTerminal, state.sort, "closed")
    if (terminalGroups.length > 1) {
      terminalGrid.className = "terminal-project-stack"
      for (const group of terminalGroups) {
        const section = el("div", "terminal-project-group")
        const head = el("div", "terminal-project-head")
        const badge = el("span", "lc-kind-badge is-quiet", group.project)
        badge.dataset.kind = "system"
        head.appendChild(badge)
        head.appendChild(el("span", "lc-count", String(group.tasks.length)))
        section.appendChild(head)

        const grid = el("div", "terminal-grid")
        for (const item of group.tasks) {
          grid.appendChild(
            renderTaskTicket(item, {
              selectedTaskId: state.selectedTaskId,
              nowMs,
              timestampMode: "closed",
              onSelectTask,
            }),
          )
        }
        section.appendChild(grid)
        terminalGrid.appendChild(section)
      }
      return
    }
  }

  terminalGrid.className = "terminal-grid"
  for (const item of visibleTerminal) {
    terminalGrid.appendChild(
      renderTaskTicket(item, {
        selectedTaskId: state.selectedTaskId,
        nowMs,
        timestampMode: "closed",
        onSelectTask,
      }),
    )
  }
}

function renderGroupedBoard(
  groupBar: HTMLElement,
  lanesContainer: HTMLElement,
  activeTasks: readonly TaskOverviewItem[],
  hasTerminalTasks: boolean,
  state: FilterState,
  nowMs: number,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): void {
  lanesContainer.className = "project-groups-stack"
  const byTag = state.groupBy === "tag"
  const collapsedSet = byTag ? state.collapsedTags : state.collapsedProjects
  const groupNoun = byTag ? "tag" : "project"
  const activeGroups = byTag
    ? groupTasksByTag(activeTasks, state.sort, "tasks")
    : groupTasksByProject(activeTasks, state.sort, "tasks")
  const groupNames = activeGroups.map((group) => group.project)

  let toggleAllBtn: HTMLButtonElement | undefined
  if (activeGroups.length > 0) {
    groupBar.hidden = false
    const left = el("div", "chip-row")
    const summaryText = `${activeGroups.length} ${groupNoun}${activeGroups.length === 1 ? "" : "s"} · ${activeTasks.length} active task${activeTasks.length === 1 ? "" : "s"}`
    left.appendChild(el("span", "lc-small-print", summaryText))
    if (groupNames.length > 1) {
      toggleAllBtn = makeExpandCollapseButton(groupNames, collapsedSet, (shouldCollapse) => {
        setAllProjectsCollapsed(groupNames, collapsedSet, shouldCollapse)
        syncFoldCardsOpenState(lanesContainer, collapsedSet)
        if (toggleAllBtn !== undefined) {
          syncExpandCollapseButton(toggleAllBtn, groupNames, collapsedSet)
        }
      })
      left.appendChild(toggleAllBtn)
    }
    groupBar.appendChild(left)
  } else {
    groupBar.hidden = true
  }

  if (activeGroups.length === 0) {
    const emptyCard = el("section", "lc-card is-compact")
    emptyCard.appendChild(
      el(
        "p",
        "lc-small-print",
        hasTerminalTasks
          ? "No active tasks match these filters — closed tasks are grouped below."
          : "No active tasks match these filters.",
      ),
    )
    lanesContainer.appendChild(emptyCard)
    return
  }

  for (const group of activeGroups) {
    const nonEmptyLanes = ACTIVE_LANES.map(([status, title]) => ({
      status,
      title,
      tasks: group.tasks.filter((item) => effectiveStatusOf(item) === status),
    })).filter((lane) => lane.tasks.length > 0)

    const isSingleLane = nonEmptyLanes.length === 1
    const lanesWrap = el("div", isSingleLane ? "swimlane-status-single" : "swimlane-status-grid")

    for (const lane of nonEmptyLanes) {
      const laneSection = el("section", "lc-cell swimlane-lane")
      laneSection.setAttribute("aria-label", `${group.project} ${lane.title} tasks`)

      const head = el("div", "swimlane-lane-head")
      const titleWrap = el("div", "chip-row")
      const dot = el("span", "lc-dot")
      dot.setAttribute("aria-hidden", "true")
      dot.dataset.tone = toneForEffectiveStatus(lane.status)
      titleWrap.appendChild(dot)
      titleWrap.appendChild(el("h3", "lc-group-label", lane.title))
      head.appendChild(titleWrap)

      const count = el("span", "lc-count", String(lane.tasks.length))
      count.dataset.tone = toneForEffectiveStatus(lane.status)
      head.appendChild(count)
      laneSection.appendChild(head)

      const cardsWrap = el("div", isSingleLane ? "ticket-grid" : "board-lane-body")
      const visible = lane.tasks.slice(0, state.visibleLimit)
      for (const item of visible) {
        cardsWrap.appendChild(
          renderTaskTicket(item, {
            selectedTaskId: state.selectedTaskId,
            nowMs,
            launcher,
            onSelectTask,
          }),
        )
      }
      laneSection.appendChild(cardsWrap)
      if (lane.tasks.length > visible.length) {
        laneSection.appendChild(
          el(
            "p",
            "lc-small-print",
            `Showing first ${visible.length} of ${lane.tasks.length} ${lane.title.toLowerCase()} tasks in ${group.project}.`,
          ),
        )
      }
      lanesWrap.appendChild(laneSection)
    }

    lanesContainer.appendChild(
      makeProjectFoldCard({
        project: group.project,
        headingTag: "h2",
        countLabel: String(group.tasks.length),
        tone: toneForTaskProjectGroup(group, "tasks"),
        tally: makeTaskGroupTally(group, "tasks"),
        isCollapsed: collapsedSet.has(group.project),
        extraClass: "project-swimlane",
        body: lanesWrap,
        onToggle: (collapsed) => {
          if (collapsed) collapsedSet.add(group.project)
          else collapsedSet.delete(group.project)
          if (toggleAllBtn !== undefined) {
            syncExpandCollapseButton(toggleAllBtn, groupNames, collapsedSet)
          }
        },
      }),
    )
  }
}

/** Render the Status Board lanes with `Blocked`, `Ongoing`, and `Open` expanded and `Waiting` / `Backlog` folded (`SRQ-RAT-212`). */
export function renderTaskBoard(
  groupBar: HTMLElement,
  lanesContainer: HTMLElement,
  boardFolds: HTMLElement,
  terminalFold: HTMLDetailsElement,
  terminalSummary: HTMLElement,
  terminalGrid: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): void {
  groupBar.replaceChildren()
  lanesContainer.replaceChildren()
  boardFolds.replaceChildren()
  const nowMs = Date.now()
  const terminalTasks = tasks.filter((item) => effectiveStatusOf(item) === "closed")

  if (state.groupBy === "project" || state.groupBy === "tag") {
    boardFolds.hidden = true
    const activeTasks = tasks.filter((item) => effectiveStatusOf(item) !== "closed")
    renderGroupedBoard(
      groupBar,
      lanesContainer,
      activeTasks,
      terminalTasks.length > 0,
      state,
      nowMs,
      onSelectTask,
      launcher,
    )
    renderTerminalSection(
      terminalFold,
      terminalSummary,
      terminalGrid,
      terminalTasks,
      state,
      nowMs,
      onSelectTask,
      activeTasks.length === 0,
    )
    return
  }

  groupBar.hidden = true
  lanesContainer.className = "board-grid"

  for (const [status, title] of PRIMARY_BOARD_LANES) {
    const laneTasks = tasks.filter((item) => effectiveStatusOf(item) === status)
    if (status === "blocked") {
      laneTasks.sort((left, right) => {
        const leftHuman = left.holdReasons.includes("human-handoff") ? 0 : 1
        const rightHuman = right.holdReasons.includes("human-handoff") ? 0 : 1
        return leftHuman - rightHuman
      })
    }
    const panel = el("section", "lc-panel")
    panel.setAttribute("aria-label", `${title} tasks`)

    const head = el("div", "lc-panel-head")
    const titleWrap = el("div", "chip-row")
    const dot = el("span", "lc-dot")
    dot.dataset.tone = toneForEffectiveStatus(status)
    titleWrap.appendChild(dot)
    titleWrap.appendChild(el("h2", "", title))
    head.appendChild(titleWrap)
    const count = el("span", "lc-count", String(laneTasks.length))
    if (laneTasks.length > 0) count.dataset.tone = toneForEffectiveStatus(status)
    head.appendChild(count)
    panel.appendChild(head)

    const body = el("div", "lc-panel-body board-lane-body")
    if (laneTasks.length === 0) {
      body.appendChild(el("p", "lc-small-print", `No ${title.toLowerCase()} tasks.`))
    } else {
      const visible = laneTasks.slice(0, state.visibleLimit)
      for (const item of visible) {
        body.appendChild(
          renderTaskTicket(item, {
            selectedTaskId: state.selectedTaskId,
            nowMs,
            launcher,
            onSelectTask,
          }),
        )
      }
      if (laneTasks.length > visible.length) {
        body.appendChild(
          el("p", "lc-small-print", `Showing first ${visible.length} of ${laneTasks.length} ${title.toLowerCase()} tasks.`),
        )
      }
    }
    panel.appendChild(body)
    lanesContainer.appendChild(panel)
  }

  for (const [status, title, subtitle] of FOLDED_BOARD_LANES) {
    const laneTasks = tasks.filter((item) => effectiveStatusOf(item) === status)
    if (laneTasks.length === 0) continue
    const fold = el("details", "lc-fold-card task-status-fold lc-attn-quiet")
    fold.dataset.statusFold = status
    fold.open = shouldAutoExpandStatusFold(status, state)

    const summary = el("summary", "task-status-fold-summary")
    const left = el("span", "chip-row")
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.tone = toneForEffectiveStatus(status)
    left.appendChild(dot)
    left.appendChild(el("strong", "", title))
    const count = el("span", "lc-count", String(laneTasks.length))
    count.dataset.tone = toneForEffectiveStatus(status)
    left.appendChild(count)
    summary.appendChild(left)
    summary.appendChild(el("span", "lc-small-print", subtitle))
    fold.appendChild(summary)

    const body = el("div", "lc-fold-card-body")
    const grid = el("div", "ticket-grid")
    const visible = laneTasks.slice(0, state.visibleLimit)
    for (const item of visible) {
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          launcher,
          onSelectTask,
        }),
      )
    }
    body.appendChild(grid)
    if (laneTasks.length > visible.length) {
      body.appendChild(
        el("p", "lc-small-print", `Showing first ${visible.length} of ${laneTasks.length} ${title.toLowerCase()} tasks.`),
      )
    }
    fold.appendChild(body)
    boardFolds.appendChild(fold)
  }
  boardFolds.hidden = boardFolds.childElementCount === 0

  renderTerminalSection(terminalFold, terminalSummary, terminalGrid, terminalTasks, state, nowMs, onSelectTask)
}
