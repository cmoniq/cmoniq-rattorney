import { el, formatRelativeTime, makeEffectiveStatusTag, makeMetaChip, makeStatusTag } from "./element.js"
import { effectiveStatusOf, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskSelectToggle } from "./launch-controls.js"
import {
  groupTasksByProject,
  setAllProjectsCollapsed,
  sliceGroupedTasks,
  toggleProjectCollapsed,
  toneForTaskProjectGroup,
} from "./project-groups.js"
import { groupTasksByTag } from "./tag-groups.js"
import {
  makeExpandCollapseButton,
  makeTaskGroupTally,
  syncExpandCollapseButton,
} from "./render-project-group.js"
import type { TaskOverviewItem } from "./types.js"

const TABLE_COLUMN_COUNT = 8

function makeChecksCell(item: TaskOverviewItem): HTMLElement {
  const { total, passed, failed } = item.verificationSummary
  if (total === 0) return el("span", "lc-small-print", "—")
  const tally = el("span", "lc-tally")
  const passSpan = el("span", "", `${passed}/${total}`)
  if (passed === total) passSpan.dataset.tone = "good"
  tally.appendChild(passSpan)
  if (failed > 0) {
    const failSpan = el("span", "", `${failed} failed`)
    failSpan.dataset.tone = "bad"
    tally.appendChild(failSpan)
  }
  return tally
}

function makeDepsCell(item: TaskOverviewItem): HTMLElement {
  const wrap = el("div", "chip-row")
  if (item.deadlockedBlockersCount > 0) {
    wrap.appendChild(makeMetaChip(`${item.deadlockedBlockersCount} deadlocked`, "bad", "Blocked by"))
  } else if (item.blockedPredecessorsCount > 0) {
    wrap.appendChild(makeMetaChip(`${item.blockedPredecessorsCount} blocked`, "bad", "Upstream"))
  } else if (item.unresolvedBlockersCount > 0) {
    wrap.appendChild(makeMetaChip(`${item.unresolvedBlockersCount} waiting`, "open", "After"))
  } else if (item.blockedBy.length > 0) {
    wrap.appendChild(makeMetaChip(`${item.blockedBy.length} done`, "good", "Predecessors"))
  }
  if (item.blocksCount > 0) {
    wrap.appendChild(makeMetaChip(String(item.blocksCount), "open", "Blocks"))
  }
  if (wrap.childElementCount === 0) {
    wrap.appendChild(el("span", "lc-small-print", "—"))
  }
  return wrap
}

function buildTaskTableRow(
  item: TaskOverviewItem,
  selectedTaskId: string,
  nowMs: number,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): HTMLTableRowElement {
  const tr = el("tr")
  tr.dataset.taskId = item.id
  if (selectedTaskId === item.id || selectedTaskId === item.shortId) {
    tr.setAttribute("aria-current", "true")
  }

  const effective = effectiveStatusOf(item)
  const queueTd = el("td", "task-queue-cell")
  const toggle = effective !== "closed" ? renderTaskSelectToggle(item, launcher, "table") : undefined
  queueTd.appendChild(toggle ?? el("span", "lc-small-print", "—"))
  tr.appendChild(queueTd)

  const idTd = el("td")
  const idBtn = el("button", "lc-text-button lc-mono task-id-btn", item.shortId)
  idBtn.type = "button"
  idBtn.title = item.id
  idBtn.addEventListener("click", () => onSelectTask(item.id))
  idTd.appendChild(idBtn)
  tr.appendChild(idTd)

  const titleTd = el("td")
  const titleCell = el("div", "task-title-cell")
  const titleBtn = el("button", "lc-text-button task-open-btn", item.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => onSelectTask(item.id))
  titleCell.appendChild(titleBtn)

  const tags = el("div", "chip-row")
  if (item.chain) tags.appendChild(makeMetaChip(item.chain, item.isAuditPlan ? "other" : undefined, "Chain"))
  if (item.batch) {
    tags.appendChild(
      makeMetaChip(item.batch.model, item.batch.readyNow ? "good" : "warn", "Batch"),
    )
  }
  if (item.delivery) {
    tags.appendChild(makeMetaChip(item.delivery.next, "accent", "Stage"))
  }
  if (item.handoff) {
    const target = `${item.handoff.to}${item.handoff.host ? ` @ ${item.handoff.host}` : ""}`
    tags.appendChild(makeMetaChip(target, item.handoff.to === "human" ? "bad" : "warn", "Handoff"))
  }
  if (item.taskFocusSummary) {
    const f = item.taskFocusSummary
    const stepLabel = f.activeStep ? `step ${f.activeStep}/${f.total}` : `${f.completed + f.skipped}/${f.total}`
    tags.appendChild(makeMetaChip(stepLabel, undefined, "Focus"))
  }
  if (item.notesCount > 0) {
    const noteTone = item.latestNote?.kind === "problem" ? "bad" : item.latestNote?.kind === "handoff" ? "warn" : undefined
    tags.appendChild(makeMetaChip(String(item.notesCount), noteTone, "Notes"))
  }
  for (const tag of item.tags.slice(0, 4)) {
    tags.appendChild(makeMetaChip(tag, undefined, "Tag"))
  }
  if (item.tags.length > 4) {
    tags.appendChild(makeMetaChip(`+${item.tags.length - 4}`, "other"))
  }
  if (tags.childElementCount > 0) titleCell.appendChild(tags)
  titleTd.appendChild(titleCell)
  tr.appendChild(titleTd)

  const statusTd = el("td")
  const statusWrap = el("div", "status-cell")
  statusWrap.appendChild(effective === "closed" ? makeStatusTag(item.status) : makeEffectiveStatusTag(effective))
  if (effective === "open") statusWrap.appendChild(makeMetaChip("Ready", "good"))
  if (item.veto) statusWrap.appendChild(makeMetaChip("Vetoed", "bad"))
  if (item.claimActive && item.claim) {
    const leaseChip = makeMetaChip("Claimed", "accent")
    leaseChip.title = `Session ${item.claim.sessionId} · lease until ${item.claim.leaseExpiresAt}`
    statusWrap.appendChild(leaseChip)
  } else if (item.leaseExpired) {
    const expiredChip = makeMetaChip("Lease expired", "warn")
    if (item.claim) expiredChip.title = `Last session ${item.claim.sessionId} · expired ${item.claim.leaseExpiresAt}`
    statusWrap.appendChild(expiredChip)
  }
  if (effective === "waiting" && item.holdReasons.includes("quota-window")) {
    statusWrap.appendChild(makeMetaChip("Quota window", "open"))
  }
  if (item.holdReasons.includes("human-handoff")) {
    statusWrap.appendChild(makeMetaChip("Human handoff", "bad"))
  }
  if (item.holdReasons.includes("handoff-wait")) {
    statusWrap.appendChild(makeMetaChip("Handoff wait", "open"))
  }
  statusTd.appendChild(statusWrap)
  tr.appendChild(statusTd)

  const projTd = el("td")
  const projBadge = el("span", "lc-kind-badge is-quiet", item.project)
  projBadge.dataset.kind = "system"
  projTd.appendChild(projBadge)
  tr.appendChild(projTd)

  const checksTd = el("td")
  checksTd.appendChild(makeChecksCell(item))
  tr.appendChild(checksTd)

  const depsTd = el("td")
  depsTd.appendChild(makeDepsCell(item))
  tr.appendChild(depsTd)

  const updatedTd = el("td")
  const timeEl = el("time", "lc-mono", formatRelativeTime(item.updatedAt, nowMs))
  timeEl.dateTime = item.updatedAt
  timeEl.title = `Updated ${item.updatedAt} · Created ${item.createdAt}`
  updatedTd.appendChild(timeEl)
  tr.appendChild(updatedTd)

  return tr
}

/** Render the dense task ledger table inside `#table-body`. */
export function renderTaskTable(
  tbody: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  selectedTaskId: string,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): void {
  tbody.replaceChildren()
  const nowMs = Date.now()
  for (const item of tasks) {
    tbody.appendChild(buildTaskTableRow(item, selectedTaskId, nowMs, onSelectTask, launcher))
  }
}

export interface GroupedTableRenderSummary {
  readonly shownCount: number
  readonly totalCount: number
  readonly hiddenGroupsCount: number
  readonly groupCount: number
  readonly projectCount: number
}

/** Render the task table grouped into collapsible per-project or per-tag sections with in-place toggle. */
export function renderGroupedTaskTable(
  tbody: HTMLElement,
  groupActionsContainer: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): GroupedTableRenderSummary {
  tbody.replaceChildren()
  groupActionsContainer.replaceChildren()
  const nowMs = Date.now()

  const byTag = state.groupBy === "tag"
  const collapsedSet = byTag ? state.collapsedTags : state.collapsedProjects
  const allGroups = byTag ? groupTasksByTag(tasks, state.sort, "tasks") : groupTasksByProject(tasks, state.sort, "tasks")
  const sliced = sliceGroupedTasks(allGroups, state.visibleLimit)
  const visibleGroups = sliced.groups.map((entry) => entry.group.project)

  const syncGroupRows = (groupKey: string, collapsed: boolean): void => {
    for (const row of tbody.querySelectorAll<HTMLTableRowElement>("tr[data-group-project]")) {
      if (row.dataset.groupProject === groupKey) row.hidden = collapsed
    }
  }

  let toggleAllBtn: HTMLButtonElement | undefined
  if (visibleGroups.length > 1) {
    toggleAllBtn = makeExpandCollapseButton(visibleGroups, collapsedSet, (shouldCollapse) => {
      setAllProjectsCollapsed(visibleGroups, collapsedSet, shouldCollapse)
      for (const btn of tbody.querySelectorAll<HTMLButtonElement>("button.table-group-toggle[data-project]")) {
        const key = btn.dataset.project
        if (key === undefined) continue
        const collapsed = collapsedSet.has(key)
        btn.setAttribute("aria-expanded", String(!collapsed))
        syncGroupRows(key, collapsed)
      }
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
    const isCollapsed = collapsedSet.has(group.project)
    const tone = toneForTaskProjectGroup(group, "tasks")
    const countLabel = visibleTasks.length < totalInGroup ? `${visibleTasks.length}/${totalInGroup}` : String(totalInGroup)

    const headerRow = el("tr", "table-project-group-row")
    headerRow.dataset.groupHeader = group.project
    const headerCell = el("td", "table-group-cell")
    headerCell.colSpan = TABLE_COLUMN_COUNT

    const toggleBtn = el("button", "lc-row lc-menu-button table-group-toggle")
    toggleBtn.type = "button"
    toggleBtn.dataset.project = group.project
    toggleBtn.setAttribute("aria-expanded", String(!isCollapsed))

    const main = el("span", "chip-row table-group-main")
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    if (tone !== undefined) dot.dataset.tone = tone
    main.appendChild(dot)

    main.appendChild(el("span", "lc-row-name", group.project))

    const count = el("span", "lc-count", countLabel)
    if (tone !== undefined) count.dataset.tone = tone
    main.appendChild(count)
    toggleBtn.appendChild(main)

    const tally = makeTaskGroupTally(group, "tasks")
    if (tally.childElementCount > 0) {
      const meta = el("span", "table-group-meta")
      meta.appendChild(tally)
      toggleBtn.appendChild(meta)
    }

    toggleBtn.addEventListener("click", () => {
      const nextCollapsed = toggleProjectCollapsed(group.project, collapsedSet)
      toggleBtn.setAttribute("aria-expanded", String(!nextCollapsed))
      syncGroupRows(group.project, nextCollapsed)
      if (toggleAllBtn !== undefined) {
        syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
      }
    })

    headerCell.appendChild(toggleBtn)
    headerRow.appendChild(headerCell)
    tbody.appendChild(headerRow)

    for (const item of visibleTasks) {
      const row = buildTaskTableRow(item, state.selectedTaskId, nowMs, onSelectTask, launcher)
      row.dataset.groupProject = group.project
      row.hidden = isCollapsed
      tbody.appendChild(row)
    }
  }

  return {
    shownCount: sliced.shownCount,
    totalCount: sliced.totalCount,
    hiddenGroupsCount: sliced.hiddenGroupsCount,
    groupCount: allGroups.length,
    projectCount: allGroups.length,
  }
}
