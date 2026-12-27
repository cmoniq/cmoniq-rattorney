import type { IncidentOverviewItem } from "./render-incidents.js"
import type { SortMode, TaskOverviewItem, TaskStatus, ViewMode } from "./types.js"

const TERMINAL_STATUSES = new Set<TaskStatus>(["resolved", "declined", "dropped", "superseded"])

/** Views that support toggling project grouping in the filter bar (1A). */
export const PROJECT_GROUPABLE_VIEWS: ReadonlySet<ViewMode> = new Set<ViewMode>([
  "tickets",
  "board",
  "table",
  "closed",
  "incidents",
])

/** Whether the given view supports the shared `Group by project` control. */
export function isProjectGroupingSupported(view: ViewMode): boolean {
  return PROJECT_GROUPABLE_VIEWS.has(view)
}

export type ProjectTaskGroupMode = "tasks" | "closed"

export interface ProjectTaskGroup {
  readonly project: string
  readonly tasks: readonly TaskOverviewItem[]
  readonly activeCount: number
  readonly terminalCount: number
  readonly blockedCount: number
  readonly ongoingCount: number
  readonly openCount: number
  readonly openWaitingCount: number
  readonly backlogCount: number
  readonly readyCount: number
  readonly resolvedCount: number
  readonly otherClosedCount: number
  readonly latestUpdatedAt: string
  readonly latestCreatedAt: string
  readonly latestClosedAt: string
}

export interface SlicedProjectTaskGroup {
  readonly group: ProjectTaskGroup
  readonly visibleTasks: readonly TaskOverviewItem[]
  readonly totalInGroup: number
}

export interface SlicedProjectTaskGroupsResult {
  readonly groups: readonly SlicedProjectTaskGroup[]
  readonly shownCount: number
  readonly totalCount: number
  readonly hiddenGroupsCount: number
}

export interface ProjectIncidentGroup {
  readonly project: string
  readonly incidents: readonly IncidentOverviewItem[]
  readonly activeCount: number
  readonly highOrCriticalActiveCount: number
  readonly openCount: number
  readonly investigatingCount: number
  readonly mitigatedCount: number
  readonly resolvedCount: number
  readonly latestUpdatedAt: string
}

export interface SlicedProjectIncidentGroup {
  readonly group: ProjectIncidentGroup
  readonly visibleIncidents: readonly IncidentOverviewItem[]
  readonly totalInGroup: number
}

export interface SlicedProjectIncidentGroupsResult {
  readonly groups: readonly SlicedProjectIncidentGroup[]
  readonly shownCount: number
  readonly totalCount: number
  readonly hiddenGroupsCount: number
}

export function buildTaskGroup(project: string, tasks: readonly TaskOverviewItem[]): ProjectTaskGroup {
  let activeCount = 0
  let terminalCount = 0
  let blockedCount = 0
  let ongoingCount = 0
  let openCount = 0
  let openWaitingCount = 0
  let backlogCount = 0
  let readyCount = 0
  let resolvedCount = 0
  let otherClosedCount = 0
  let latestUpdatedAt = ""
  let latestCreatedAt = ""
  let latestClosedAt = ""

  for (const task of tasks) {
    if (task.updatedAt > latestUpdatedAt) latestUpdatedAt = task.updatedAt
    if (task.createdAt > latestCreatedAt) latestCreatedAt = task.createdAt
    const closedStamp = task.closedAt ?? task.updatedAt
    if (closedStamp > latestClosedAt) latestClosedAt = closedStamp

    if (TERMINAL_STATUSES.has(task.status)) {
      terminalCount += 1
      if (task.status === "resolved") resolvedCount += 1
      else otherClosedCount += 1
    } else {
      activeCount += 1
      if (task.status === "blocked") blockedCount += 1
      else if (task.status === "ongoing") ongoingCount += 1
      else if (task.status === "open") {
        openCount += 1
        if (!task.isReady) openWaitingCount += 1
      } else if (task.status === "backlog") backlogCount += 1
      if (task.isReady) readyCount += 1
    }
  }

  return {
    project,
    tasks,
    activeCount,
    terminalCount,
    blockedCount,
    ongoingCount,
    openCount,
    openWaitingCount,
    backlogCount,
    readyCount,
    resolvedCount,
    otherClosedCount,
    latestUpdatedAt,
    latestCreatedAt,
    latestClosedAt,
  }
}

export function compareTaskProjectGroups(
  left: ProjectTaskGroup,
  right: ProjectTaskGroup,
  sort: SortMode,
  mode: ProjectTaskGroupMode,
): number {
  if (mode === "closed") {
    const byClosed = right.latestClosedAt.localeCompare(left.latestClosedAt)
    if (byClosed !== 0) return byClosed
    return left.project.localeCompare(right.project)
  }
  if (sort === "project" || sort === "title") {
    return left.project.localeCompare(right.project)
  }
  if (sort === "updated") {
    const byUpdated = right.latestUpdatedAt.localeCompare(left.latestUpdatedAt)
    if (byUpdated !== 0) return byUpdated
    return left.project.localeCompare(right.project)
  }
  if (sort === "created") {
    const byCreated = right.latestCreatedAt.localeCompare(left.latestCreatedAt)
    if (byCreated !== 0) return byCreated
    return left.project.localeCompare(right.project)
  }
  // Default "status" sort: surface blocked, then ongoing, then ready, then active projects first; A–Z tie-break.
  const leftBlocked = left.blockedCount > 0 ? 1 : 0
  const rightBlocked = right.blockedCount > 0 ? 1 : 0
  if (leftBlocked !== rightBlocked) return rightBlocked - leftBlocked

  const leftOngoing = left.ongoingCount > 0 ? 1 : 0
  const rightOngoing = right.ongoingCount > 0 ? 1 : 0
  if (leftOngoing !== rightOngoing) return rightOngoing - leftOngoing

  const leftReady = left.readyCount > 0 ? 1 : 0
  const rightReady = right.readyCount > 0 ? 1 : 0
  if (leftReady !== rightReady) return rightReady - leftReady

  const leftActive = left.activeCount > 0 ? 1 : 0
  const rightActive = right.activeCount > 0 ? 1 : 0
  if (leftActive !== rightActive) return rightActive - leftActive

  return left.project.localeCompare(right.project)
}

/** Group pre-sorted tasks by `project`, preserving per-project item order and sorting groups predictably. */
export function groupTasksByProject(
  tasks: readonly TaskOverviewItem[],
  sort: SortMode,
  mode: ProjectTaskGroupMode = "tasks",
): ProjectTaskGroup[] {
  const buckets = new Map<string, TaskOverviewItem[]>()
  for (const task of tasks) {
    let list = buckets.get(task.project)
    if (list === undefined) {
      list = []
      buckets.set(task.project, list)
    }
    list.push(task)
  }

  const groups: ProjectTaskGroup[] = []
  for (const [project, members] of buckets.entries()) {
    groups.push(buildTaskGroup(project, members))
  }
  groups.sort((left, right) => compareTaskProjectGroups(left, right, sort, mode))
  return groups
}

/** Allocate a `visibleLimit` budget cleanly across project groups without splitting a project across two headers. */
export function sliceGroupedTasks(
  groups: readonly ProjectTaskGroup[],
  visibleLimit: number,
): SlicedProjectTaskGroupsResult {
  const budget = Math.max(0, visibleLimit)
  const sliced: SlicedProjectTaskGroup[] = []
  let shownCount = 0
  let totalCount = 0
  let hiddenGroupsCount = 0

  for (const group of groups) {
    totalCount += group.tasks.length
    const remaining = budget - shownCount
    if (remaining <= 0) {
      hiddenGroupsCount += 1
      continue
    }
    const visibleTasks = group.tasks.slice(0, remaining)
    shownCount += visibleTasks.length
    sliced.push({
      group,
      visibleTasks,
      totalInGroup: group.tasks.length,
    })
  }

  return { groups: sliced, shownCount, totalCount, hiddenGroupsCount }
}

/** Semantic Ligne Claire tone for a project task group header dot and count badge. */
export function toneForTaskProjectGroup(
  group: ProjectTaskGroup,
  mode: ProjectTaskGroupMode,
): string | undefined {
  if (mode === "closed") {
    return group.resolvedCount > 0 ? "good" : "other"
  }
  if (group.blockedCount > 0) return "bad"
  if (group.ongoingCount > 0) return "warn"
  if (group.readyCount > 0) return "good"
  if (group.openCount > 0) return "open"
  if (group.backlogCount > 0) return "other"
  if (group.resolvedCount > 0) return "good"
  return "other"
}

/** Group incidents by `project`, prioritizing projects with critical/high active incidents first. */
export function groupIncidentsByProject(incidents: readonly IncidentOverviewItem[]): ProjectIncidentGroup[] {
  return buildIncidentGroups(incidents, (inc) => [inc.project])
}

export function buildIncidentGroups(
  incidents: readonly IncidentOverviewItem[],
  keysOf: (incident: IncidentOverviewItem) => readonly string[],
  untaggedLabel?: string,
): ProjectIncidentGroup[] {
  const buckets = new Map<string, IncidentOverviewItem[]>()
  for (const incident of incidents) {
    for (const key of keysOf(incident)) {
      let list = buckets.get(key)
      if (list === undefined) {
        list = []
        buckets.set(key, list)
      }
      list.push(incident)
    }
  }

  const groups: ProjectIncidentGroup[] = []
  for (const [project, members] of buckets.entries()) {
    let activeCount = 0
    let highOrCriticalActiveCount = 0
    let openCount = 0
    let investigatingCount = 0
    let mitigatedCount = 0
    let resolvedCount = 0
    let latestUpdatedAt = ""

    for (const incident of members) {
      if (incident.updatedAt > latestUpdatedAt) latestUpdatedAt = incident.updatedAt
      if (incident.status === "resolved") {
        resolvedCount += 1
      } else {
        activeCount += 1
        if (incident.severity === "critical" || incident.severity === "high") {
          highOrCriticalActiveCount += 1
        }
        if (incident.status === "open") openCount += 1
        else if (incident.status === "investigating") investigatingCount += 1
        else if (incident.status === "mitigated") mitigatedCount += 1
      }
    }

    groups.push({
      project,
      incidents: members,
      activeCount,
      highOrCriticalActiveCount,
      openCount,
      investigatingCount,
      mitigatedCount,
      resolvedCount,
      latestUpdatedAt,
    })
  }

  groups.sort((left, right) => {
    if (untaggedLabel !== undefined) {
      const leftUntagged = left.project === untaggedLabel ? 1 : 0
      const rightUntagged = right.project === untaggedLabel ? 1 : 0
      if (leftUntagged !== rightUntagged) return leftUntagged - rightUntagged
    }
    const leftCrit = left.highOrCriticalActiveCount > 0 ? 1 : 0
    const rightCrit = right.highOrCriticalActiveCount > 0 ? 1 : 0
    if (leftCrit !== rightCrit) return rightCrit - leftCrit

    const leftActive = left.activeCount > 0 ? 1 : 0
    const rightActive = right.activeCount > 0 ? 1 : 0
    if (leftActive !== rightActive) return rightActive - leftActive

    if (left.activeCount !== right.activeCount) return right.activeCount - left.activeCount

    const byUpdated = right.latestUpdatedAt.localeCompare(left.latestUpdatedAt)
    if (byUpdated !== 0) return byUpdated

    return left.project.localeCompare(right.project)
  })

  return groups
}

/** Allocate a `visibleLimit` budget across incident project groups without splitting a project. */
export function sliceGroupedIncidents(
  groups: readonly ProjectIncidentGroup[],
  visibleLimit: number,
): SlicedProjectIncidentGroupsResult {
  const budget = Math.max(0, visibleLimit)
  const sliced: SlicedProjectIncidentGroup[] = []
  let shownCount = 0
  let totalCount = 0
  let hiddenGroupsCount = 0

  for (const group of groups) {
    totalCount += group.incidents.length
    const remaining = budget - shownCount
    if (remaining <= 0) {
      hiddenGroupsCount += 1
      continue
    }
    const visibleIncidents = group.incidents.slice(0, remaining)
    shownCount += visibleIncidents.length
    sliced.push({
      group,
      visibleIncidents,
      totalInGroup: group.incidents.length,
    })
  }

  return { groups: sliced, shownCount, totalCount, hiddenGroupsCount }
}

/** Semantic Ligne Claire tone for an incident project group header dot and count badge. */
export function toneForIncidentProjectGroup(group: ProjectIncidentGroup): string | undefined {
  if (group.highOrCriticalActiveCount > 0) return "bad"
  if (group.activeCount > 0) return "warn"
  if (group.resolvedCount > 0) return "good"
  return undefined
}

/** Whether every project in the currently rendered list is collapsed. */
export function areAllProjectsCollapsed(
  projects: readonly string[],
  collapsed: ReadonlySet<string>,
): boolean {
  return projects.length > 0 && projects.every((project) => collapsed.has(project))
}

/** Collapse or expand all currently rendered projects in the shared collapse state set. */
export function setAllProjectsCollapsed(
  projects: readonly string[],
  collapsed: Set<string>,
  shouldCollapse: boolean,
): void {
  for (const project of projects) {
    if (shouldCollapse) collapsed.add(project)
    else collapsed.delete(project)
  }
}

/** Toggle one project's collapsed state and return whether it is now collapsed. */
export function toggleProjectCollapsed(project: string, collapsed: Set<string>): boolean {
  if (collapsed.has(project)) {
    collapsed.delete(project)
    return false
  }
  collapsed.add(project)
  return true
}
