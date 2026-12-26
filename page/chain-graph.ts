import { getSpecialChainSpec, type SpecialChainId } from "./special-chains.js"
import type { ChainFilterMode, TaskOverviewItem, TaskStatus } from "./types.js"

const TERMINAL_STATUSES = new Set<TaskStatus>(["resolved", "declined", "dropped", "superseded"])
function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}

/** Aggregated group representing either a named chain or an unnamed dependency cluster. */
export interface ChainGroup {
  readonly key: string
  readonly name: string
  readonly isNamed: boolean
  readonly specialKind?: SpecialChainId
  readonly tasks: readonly TaskOverviewItem[]
  readonly activeCount: number
  readonly resolvedCount: number
  readonly terminalCount: number
  readonly stuckCount: number
  readonly blockedCount: number
  readonly ongoingCount: number
  readonly readyCount: number
  readonly projects: readonly string[]
  readonly latestUpdate: string
}

function sortStageTasks(tasks: TaskOverviewItem[]): TaskOverviewItem[] {
  return tasks.sort((a, b) => {
    const aTerm = Number(isTerminal(a.status))
    const bTerm = Number(isTerminal(b.status))
    if (aTerm !== bTerm) return aTerm - bTerm
    if (a.isReady !== b.isReady) return a.isReady ? -1 : 1
    if (a.status === "blocked" && b.status !== "blocked") return -1
    if (b.status === "blocked" && a.status !== "blocked") return 1
    if (a.status === "ongoing" && b.status !== "ongoing") return -1
    if (b.status === "ongoing" && a.status !== "ongoing") return 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

/** Partition tasks inside one chain into topological dependency stages (cycle-safe). */
export function computeDependencyStages(tasks: readonly TaskOverviewItem[]): {
  readonly stages: readonly (readonly TaskOverviewItem[])[]
  readonly hasInternalEdges: boolean
} {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const hasInternalEdges = tasks.some((task) => task.blockedBy.some((id) => id !== task.id && byId.has(id)))
  if (!hasInternalEdges) {
    return { stages: [sortStageTasks([...tasks])], hasInternalEdges: false }
  }

  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    inDegree.set(task.id, 0)
    dependents.set(task.id, [])
  }
  for (const task of tasks) {
    const seen = new Set<string>()
    for (const predId of task.blockedBy) {
      if (predId === task.id || seen.has(predId) || !byId.has(predId)) continue
      seen.add(predId)
      inDegree.set(task.id, (inDegree.get(task.id) ?? 0) + 1)
      dependents.get(predId)!.push(task.id)
    }
  }

  const stages: TaskOverviewItem[][] = []
  const placed = new Set<string>()
  let frontier = tasks.filter((task) => (inDegree.get(task.id) ?? 0) === 0)

  while (frontier.length > 0) {
    sortStageTasks(frontier)
    stages.push(frontier)
    const nextFrontier: TaskOverviewItem[] = []
    for (const node of frontier) {
      placed.add(node.id)
      for (const depId of dependents.get(node.id) ?? []) {
        const nextDeg = (inDegree.get(depId) ?? 1) - 1
        inDegree.set(depId, nextDeg)
        if (nextDeg === 0) {
          const dep = byId.get(depId)
          if (dep) nextFrontier.push(dep)
        }
      }
    }
    frontier = nextFrontier
  }

  const remaining = tasks.filter((task) => !placed.has(task.id))
  if (remaining.length > 0) stages.push(sortStageTasks(remaining))
  return { stages, hasInternalEdges: true }
}

function buildGroupStats(key: string, name: string, isNamed: boolean, tasks: readonly TaskOverviewItem[]): ChainGroup {
  let activeCount = 0
  let resolvedCount = 0
  let terminalCount = 0
  let stuckCount = 0
  let blockedCount = 0
  let ongoingCount = 0
  let readyCount = 0
  let latestUpdate = ""
  const projectSet = new Set<string>()

  for (const task of tasks) {
    projectSet.add(task.project)
    if (task.updatedAt > latestUpdate) latestUpdate = task.updatedAt
    if (isTerminal(task.status)) {
      terminalCount += 1
      if (task.status === "resolved") resolvedCount += 1
    } else {
      activeCount += 1
      if (task.status === "blocked") stuckCount += 1
      if (task.status === "blocked" || task.unresolvedBlockersCount > 0) blockedCount += 1
      if (task.status === "ongoing") ongoingCount += 1
      if (task.isReady) readyCount += 1
    }
  }

  const special = isNamed ? getSpecialChainSpec(name) : undefined
  return {
    key,
    name,
    isNamed,
    ...(special ? { specialKind: special.id } : {}),
    tasks,
    activeCount,
    resolvedCount,
    terminalCount,
    stuckCount,
    blockedCount,
    ongoingCount,
    readyCount,
    projects: [...projectSet].sort(),
    latestUpdate,
  }
}

/** Group scoped tasks into named chains plus multi-task unnamed dependency clusters. */
export function buildChainGroups(tasks: readonly TaskOverviewItem[]): ChainGroup[] {
  const byChain = new Map<string, TaskOverviewItem[]>()
  const unchained: TaskOverviewItem[] = []

  for (const task of tasks) {
    if (task.chain) {
      let bucket = byChain.get(task.chain)
      if (!bucket) {
        bucket = []
        byChain.set(task.chain, bucket)
      }
      bucket.push(task)
    } else {
      unchained.push(task)
    }
  }

  const groups: ChainGroup[] = []
  for (const [chainName, members] of byChain.entries()) {
    groups.push(buildGroupStats(`named:${chainName}`, chainName, true, members))
  }

  const unchainedById = new Map(unchained.map((task) => [task.id, task]))
  const neighbors = new Map<string, Set<string>>()
  for (const task of unchained) neighbors.set(task.id, new Set())
  for (const task of unchained) {
    for (const predId of task.blockedBy) {
      if (predId === task.id || !unchainedById.has(predId)) continue
      neighbors.get(task.id)!.add(predId)
      neighbors.get(predId)!.add(task.id)
    }
  }

  const visited = new Set<string>()
  for (const task of unchained) {
    if (visited.has(task.id) || (neighbors.get(task.id)?.size ?? 0) === 0) continue
    const component: TaskOverviewItem[] = []
    const queue: string[] = [task.id]
    visited.add(task.id)
    while (queue.length > 0) {
      const id = queue.shift()!
      const member = unchainedById.get(id)
      if (member) component.push(member)
      for (const nextId of neighbors.get(id) ?? []) {
        if (!visited.has(nextId)) {
          visited.add(nextId)
          queue.push(nextId)
        }
      }
    }
    if (component.length > 1) {
      const roots = component.filter((m) => !m.blockedBy.some((p) => unchainedById.has(p)))
      const anchor = (roots[0] ?? component[0])!
      groups.push(
        buildGroupStats(`cluster:${anchor.id}`, `Dependency group · ${anchor.shortId}`, false, component),
      )
    }
  }

  return groups.sort((a, b) => {
    const aSpecial = a.specialKind ? 1 : 0
    const bSpecial = b.specialKind ? 1 : 0
    if (aSpecial !== bSpecial) return aSpecial - bSpecial
    if (a.specialKind && b.specialKind) {
      const aOrder = getSpecialChainSpec(a.specialKind)?.order ?? 99
      const bOrder = getSpecialChainSpec(b.specialKind)?.order ?? 99
      if (aOrder !== bOrder) return aOrder - bOrder
    }
    const aDone = a.activeCount === 0 ? 1 : 0
    const bDone = b.activeCount === 0 ? 1 : 0
    if (aDone !== bDone) return aDone - bDone
    if (a.blockedCount > 0 !== b.blockedCount > 0) return a.blockedCount > 0 ? -1 : 1
    if (a.ongoingCount > 0 !== b.ongoingCount > 0) return a.ongoingCount > 0 ? -1 : 1
    if (a.readyCount > 0 !== b.readyCount > 0) return a.readyCount > 0 ? -1 : 1
    return b.latestUpdate.localeCompare(a.latestUpdate)
  })
}

export function matchesChainFilter(group: ChainGroup, mode: ChainFilterMode): boolean {
  if (mode === "active") return group.activeCount > 0
  if (mode === "feature") return !group.specialKind && group.activeCount > 0
  if (mode === "special") return Boolean(group.specialKind)
  if (mode === "blocked") return group.specialKind === "deferred" ? false : group.blockedCount > 0
  if (mode === "completed") return group.activeCount === 0
  return true
}
