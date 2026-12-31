import { buildIncidentTriageInfo, type IncidentTriageSignal } from "../core/incident-triage.js"
import type { Memory, MemoryKind } from "../core/memory-model.js"
import { classifyTasks, type EffectiveTaskStatus } from "../core/task-classification.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Incident, IncidentSeverity, IncidentStatus, Task, TaskStatus } from "../core/work-model.js"
import { unwrapCachedRemoteStore } from "../store/split-store.js"
import { StoreUnavailableError, type Store } from "../store/types.js"
import type { TaskFacetCount } from "./task-overview-model.js"

const SEVERITY_ORDER: Readonly<Record<IncidentSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
}

const INCIDENT_STATUS_ORDER: Readonly<Record<IncidentStatus, number>> = {
  open: 0,
  investigating: 1,
  mitigated: 2,
  resolved: 3,
}

const RECORDS_TTL_MS = 30_000

/** Linked remediation task reference shown on an incident card. */
export interface IncidentTaskRef {
  readonly id: string
  readonly shortId: string
  readonly status?: TaskStatus
  readonly effectiveStatus?: EffectiveTaskStatus
  readonly missing?: boolean
}

/** Read-only incident row returned by `GET /api/incidents`. */
export interface IncidentOverviewItem {
  readonly id: string
  readonly title: string
  readonly severity: IncidentSeverity
  readonly status: IncidentStatus
  readonly project: string
  readonly tags: readonly string[]
  readonly evidence?: string
  readonly rootCause?: string
  readonly remediationTasks: readonly IncidentTaskRef[]
  readonly triageSignals?: readonly IncidentTriageSignal[]
  readonly commits: readonly string[]
  readonly requestIds: readonly string[]
  readonly requirements?: Incident["requirements"]
  readonly createdAt: string
  readonly updatedAt: string
  readonly resolvedAt?: string
}

/** Full JSON payload answered by `GET /api/incidents`. */
export interface IncidentOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly counts: {
    readonly total: number
    readonly active: number
    readonly open: number
    readonly investigating: number
    readonly mitigated: number
    readonly resolved: number
    readonly highOrCriticalActive: number
  }
  readonly projects: readonly TaskFacetCount[]
  readonly tags: readonly TaskFacetCount[]
  readonly incidents: readonly IncidentOverviewItem[]
}

/** Read-only memory row returned by `GET /api/memories`. */
export interface MemoryOverviewItem {
  readonly id: string
  readonly title: string
  readonly date: string
  readonly kind?: MemoryKind
  readonly tags: readonly string[]
  readonly body: string
  readonly supersedes: readonly string[]
  readonly supersededBy: readonly string[]
  readonly createdAt: string
}

/** Full JSON payload answered by `GET /api/memories`. */
export interface MemoryOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly counts: {
    readonly total: number
    readonly active: number
    readonly superseded: number
    readonly tagsCount: number
  }
  readonly tags: readonly TaskFacetCount[]
  readonly memories: readonly MemoryOverviewItem[]
}

function collectFacets(values: readonly string[]): TaskFacetCount[] {
  const counts = new Map<string, number>()
  for (const val of values) counts.set(val, (counts.get(val) ?? 0) + 1)
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

/** Build the read-only incidents overview payload sorted by status, severity, and recency. */
export function buildIncidentOverview(
  incidents: readonly Incident[],
  nowMs: number = Date.now(),
  triageOptions?: { readonly tasks?: readonly Task[]; readonly taskLookupFailed?: boolean },
): IncidentOverviewResponse {
  let open = 0
  let investigating = 0
  let mitigated = 0
  let resolved = 0
  let highOrCriticalActive = 0

  const tasksById = new Map<string, Task>()
  let effectiveStatuses: Map<string, EffectiveTaskStatus> | undefined
  if (triageOptions?.tasks && triageOptions.tasks.length > 0 && !triageOptions.taskLookupFailed) {
    for (const task of triageOptions.tasks) {
      tasksById.set(task.id, task)
      tasksById.set(deriveShortTaskId(task.id), task)
    }
    const byId = new Map(triageOptions.tasks.map((t) => [t.id, t]))
    const classified = classifyTasks(triageOptions.tasks, byId, nowMs)
    effectiveStatuses = new Map([...classified.entries()].map(([id, val]) => [id, val.effectiveStatus]))
  }

  const allTags: string[] = []
  const items: IncidentOverviewItem[] = incidents.map((inc) => {
    if (inc.status === "open") open += 1
    else if (inc.status === "investigating") investigating += 1
    else if (inc.status === "mitigated") mitigated += 1
    else resolved += 1
    if (inc.status !== "resolved" && (inc.severity === "critical" || inc.severity === "high")) {
      highOrCriticalActive += 1
    }
    const tags = [...(inc.tags ?? [])]
    for (const tag of tags) allTags.push(tag)
    const triage = triageOptions
      ? buildIncidentTriageInfo({
          incident: inc,
          tasksById,
          effectiveStatuses,
          nowMs,
          taskLookupFailed: triageOptions.taskLookupFailed,
        })
      : undefined
    const remediationTasks: IncidentTaskRef[] = triage
      ? triage.remediationTasks.map((ref) => ({
          id: ref.id,
          shortId: ref.shortId,
          ...(ref.status ? { status: ref.status } : {}),
          ...(ref.effectiveStatus ? { effectiveStatus: ref.effectiveStatus } : {}),
          ...(ref.missing ? { missing: true } : {}),
        }))
      : inc.remediationTaskIds.map((id) => ({ id, shortId: deriveShortTaskId(id) }))
    return {
      id: inc.id,
      title: inc.title,
      severity: inc.severity,
      status: inc.status,
      project: inc.project,
      tags,
      ...(inc.evidence ? { evidence: inc.evidence } : {}),
      ...(inc.rootCause ? { rootCause: inc.rootCause } : {}),
      remediationTasks,
      ...(triage && triage.triageSignals.length > 0 ? { triageSignals: triage.triageSignals } : {}),
      commits: [...inc.commits],
      requestIds: [...inc.requestIds],
      ...(inc.requirements && inc.requirements.length > 0 ? { requirements: inc.requirements } : {}),
      createdAt: inc.createdAt,
      updatedAt: inc.updatedAt,
      ...(inc.resolvedAt ? { resolvedAt: inc.resolvedAt } : {}),
    }
  })

  items.sort((a, b) => {
    const st = INCIDENT_STATUS_ORDER[a.status] - INCIDENT_STATUS_ORDER[b.status]
    if (st !== 0) return st
    const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    if (sev !== 0) return sev
    return b.updatedAt.localeCompare(a.updatedAt)
  })

  const active = open + investigating + mitigated
  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    counts: { total: items.length, active, open, investigating, mitigated, resolved, highOrCriticalActive },
    projects: collectFacets(items.map((i) => i.project)),
    tags: collectFacets(allTags),
    incidents: items,
  }
}

/** Build the read-only memories overview payload with computed reverse supersession links. */
export function buildMemoryOverview(
  memories: readonly Memory[],
  nowMs: number = Date.now(),
): MemoryOverviewResponse {
  const supersededByMap = new Map<string, string[]>()
  for (const mem of memories) {
    for (const oldId of mem.supersedes ?? []) {
      const list = supersededByMap.get(oldId) ?? []
      list.push(mem.id)
      supersededByMap.set(oldId, list)
    }
  }

  let superseded = 0
  const allTags: string[] = []
  const items: MemoryOverviewItem[] = memories.map((mem) => {
    const revLinks = supersededByMap.get(mem.id) ?? []
    if (revLinks.length > 0) superseded += 1
    for (const tag of mem.tags) allTags.push(tag)
    return {
      id: mem.id,
      title: mem.title,
      date: mem.date,
      ...(mem.kind !== undefined ? { kind: mem.kind } : {}),
      tags: [...mem.tags],
      body: mem.body,
      supersedes: [...(mem.supersedes ?? [])],
      supersededBy: revLinks,
      createdAt: mem.createdAt,
    }
  })

  items.sort((a, b) => {
    const aSup = Number(a.supersededBy.length > 0)
    const bSup = Number(b.supersededBy.length > 0)
    if (aSup !== bSup) return aSup - bSup
    return b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt)
  })

  const tags = collectFacets(allTags)
  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    counts: { total: items.length, active: items.length - superseded, superseded, tagsCount: tags.length },
    tags,
    memories: items,
  }
}

/** Short-TTL cached reader for incidents & memories on network-backed stores (direct on local stores). */
export function createWorkRecordsReader(
  store: Store,
  useCache: boolean,
  now: () => number,
): {
  listIncidents(forceRefresh?: boolean): Promise<Incident[]>
  listMemories(forceRefresh?: boolean): Promise<Memory[]>
} {
  const cachedRemote = unwrapCachedRemoteStore(store)
  let incCache: { items: Incident[]; at: number } | undefined
  let memCache: { items: Memory[]; at: number } | undefined

  return {
    async listIncidents(forceRefresh = false): Promise<Incident[]> {
      if (useCache && !forceRefresh && incCache && now() - incCache.at < RECORDS_TTL_MS) return incCache.items
      try {
        const docs = await store.listIncidents()
        const items = docs.map((doc) => doc.value)
        if (useCache) incCache = { items, at: now() }
        return items
      } catch (err) {
        if (err instanceof StoreUnavailableError && cachedRemote) {
          return cachedRemote.cache.readDocs<Incident>("incidents", () => true).map((d) => d.value)
        }
        throw err
      }
    },
    async listMemories(forceRefresh = false): Promise<Memory[]> {
      if (useCache && !forceRefresh && memCache && now() - memCache.at < RECORDS_TTL_MS) return memCache.items
      try {
        const docs = await store.listMemories()
        const items = docs.map((doc) => doc.value)
        if (useCache) memCache = { items, at: now() }
        return items
      } catch (err) {
        if (err instanceof StoreUnavailableError && cachedRemote) {
          return cachedRemote.cache.readDocs<Memory>("memories", () => true).map((d) => d.value)
        }
        throw err
      }
    },
  }
}
