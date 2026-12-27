import {
  buildIncidentGroups,
  buildTaskGroup,
  compareTaskProjectGroups,
  isProjectGroupingSupported,
  type ProjectIncidentGroup,
  type ProjectTaskGroup,
  type ProjectTaskGroupMode,
} from "./project-groups.js"
import type { IncidentOverviewItem } from "./render-incidents.js"
import type { MemoryOverviewItem } from "./render-memory-ticket.js"
import type { GroupByMode, SortMode, TaskOverviewItem, ViewMode } from "./types.js"

/** Group label for items carrying no tags when grouped by tag (always sorted last). */
export const UNTAGGED_GROUP_LABEL = "Untagged"

/** Views that support grouping by tag (`Flat / Project / Tag`). */
export const TAG_GROUPABLE_VIEWS: ReadonlySet<ViewMode> = new Set<ViewMode>([
  "tickets",
  "board",
  "table",
  "closed",
  "incidents",
  "memories",
])

/** Whether the given view supports grouping by tag. */
export function isTagGroupingSupported(view: ViewMode): boolean {
  return TAG_GROUPABLE_VIEWS.has(view)
}

/** Resolve the effective grouping mode for a view (e.g., `memories` has no project field). */
export function effectiveGroupBy(view: ViewMode, groupBy: GroupByMode): GroupByMode {
  if (groupBy === "project" && isProjectGroupingSupported(view)) return "project"
  if (groupBy === "tag" && isTagGroupingSupported(view)) return "tag"
  return ""
}

/** Group pre-sorted tasks by tag (multi-tag tasks appear under each tag; `Untagged` sorts last). */
export function groupTasksByTag(
  tasks: readonly TaskOverviewItem[],
  sort: SortMode,
  mode: ProjectTaskGroupMode = "tasks",
): ProjectTaskGroup[] {
  const buckets = new Map<string, TaskOverviewItem[]>()
  for (const task of tasks) {
    const keys = task.tags.length > 0 ? task.tags : [UNTAGGED_GROUP_LABEL]
    for (const key of keys) {
      let list = buckets.get(key)
      if (list === undefined) {
        list = []
        buckets.set(key, list)
      }
      list.push(task)
    }
  }

  const groups: ProjectTaskGroup[] = []
  for (const [tag, members] of buckets.entries()) {
    groups.push(buildTaskGroup(tag, members))
  }
  groups.sort((left, right) => {
    const leftUntagged = left.project === UNTAGGED_GROUP_LABEL ? 1 : 0
    const rightUntagged = right.project === UNTAGGED_GROUP_LABEL ? 1 : 0
    if (leftUntagged !== rightUntagged) return leftUntagged - rightUntagged
    return compareTaskProjectGroups(left, right, sort, mode)
  })
  return groups
}

/** Group incidents by tag (multi-tag incidents appear under each tag; `Untagged` sorts last). */
export function groupIncidentsByTag(incidents: readonly IncidentOverviewItem[]): ProjectIncidentGroup[] {
  return buildIncidentGroups(
    incidents,
    (inc) => (inc.tags.length > 0 ? inc.tags : [UNTAGGED_GROUP_LABEL]),
    UNTAGGED_GROUP_LABEL,
  )
}

export interface MemoryTagGroup {
  readonly tag: string
  readonly memories: readonly MemoryOverviewItem[]
  readonly activeCount: number
  readonly supersededCount: number
  readonly latestDate: string
}

export interface SlicedMemoryTagGroup {
  readonly group: MemoryTagGroup
  readonly visibleMemories: readonly MemoryOverviewItem[]
  readonly totalInGroup: number
}

export interface SlicedMemoryTagGroupsResult {
  readonly groups: readonly SlicedMemoryTagGroup[]
  readonly shownCount: number
  readonly totalCount: number
  readonly hiddenGroupsCount: number
}

/** Group memories by tag (multi-tag memories appear under each tag; `Untagged` sorts last). */
export function groupMemoriesByTag(memories: readonly MemoryOverviewItem[]): MemoryTagGroup[] {
  const buckets = new Map<string, MemoryOverviewItem[]>()
  for (const mem of memories) {
    const keys = mem.tags.length > 0 ? mem.tags : [UNTAGGED_GROUP_LABEL]
    for (const key of keys) {
      let list = buckets.get(key)
      if (list === undefined) {
        list = []
        buckets.set(key, list)
      }
      list.push(mem)
    }
  }

  const groups: MemoryTagGroup[] = []
  for (const [tag, members] of buckets.entries()) {
    let activeCount = 0
    let supersededCount = 0
    let latestDate = ""
    for (const mem of members) {
      if (mem.supersededBy.length > 0) supersededCount += 1
      else activeCount += 1
      const stamp = mem.date || mem.createdAt.slice(0, 10)
      if (stamp > latestDate) latestDate = stamp
    }
    groups.push({ tag, memories: members, activeCount, supersededCount, latestDate })
  }

  groups.sort((left, right) => {
    const leftUntagged = left.tag === UNTAGGED_GROUP_LABEL ? 1 : 0
    const rightUntagged = right.tag === UNTAGGED_GROUP_LABEL ? 1 : 0
    if (leftUntagged !== rightUntagged) return leftUntagged - rightUntagged
    if (left.activeCount !== right.activeCount) return right.activeCount - left.activeCount
    if (left.memories.length !== right.memories.length) return right.memories.length - left.memories.length
    return left.tag.localeCompare(right.tag)
  })
  return groups
}

/** Allocate a `visibleLimit` budget across memory tag groups without splitting a group header. */
export function sliceGroupedMemories(
  groups: readonly MemoryTagGroup[],
  visibleLimit: number,
): SlicedMemoryTagGroupsResult {
  const budget = Math.max(0, visibleLimit)
  const sliced: SlicedMemoryTagGroup[] = []
  let shownCount = 0
  let totalCount = 0
  let hiddenGroupsCount = 0

  for (const group of groups) {
    totalCount += group.memories.length
    const remaining = budget - shownCount
    if (remaining <= 0) {
      hiddenGroupsCount += 1
      continue
    }
    const visibleMemories = group.memories.slice(0, remaining)
    shownCount += visibleMemories.length
    sliced.push({ group, visibleMemories, totalInGroup: group.memories.length })
  }

  return { groups: sliced, shownCount, totalCount, hiddenGroupsCount }
}

/** Semantic Ligne Claire tone for a memory tag group header dot and count badge. */
export function toneForMemoryTagGroup(group: MemoryTagGroup): string | undefined {
  if (group.activeCount > 0) return "accent"
  if (group.supersededCount > 0) return "other"
  return undefined
}
