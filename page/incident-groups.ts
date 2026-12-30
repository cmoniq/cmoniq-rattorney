import type { IncidentOverviewItem } from "./render-incidents.js"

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
