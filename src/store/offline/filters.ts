import type { MessageRecord } from "../../core/model.js"
import { REQUEST_OPEN, REQUEST_UNCONFIRMED } from "../../core/states.js"
import { matchesTagsFilter } from "../../core/tags.js"
import type { Incident, Task } from "../../core/work-model.js"
import type { Memory, MemoryFilter } from "../../core/memory-model.js"
import type { IncidentFilter, MessageFilter, TaskFilter } from "../types.js"

/**
 * The filters of the listings, applied to the cached documents.
 *
 * The cache has to answer a listing exactly as the remote server would answer it, so the rules
 * live in one place and both use them.
 */

/** Whether a message holds at least one open or unconfirmed request. */
export function hasOpenRequest(record: MessageRecord): boolean {
  return (record.requests ?? []).some(
    (req) => req.state === REQUEST_OPEN || req.state === REQUEST_UNCONFIRMED,
  )
}

/** The records of one state, repository, common directory or open-request set. */
export function matchesMessage(record: MessageRecord, filter?: MessageFilter): boolean {
  if (filter?.state && record.state !== filter.state) return false
  if (filter?.repo && record.repo !== filter.repo) return false
  if (filter?.repoCommon && record.repoCommon !== filter.repoCommon) return false
  if (filter?.openOnly && !hasOpenRequest(record)) return false
  return true
}

/** The tasks of one project, chain, status set, tag set, ID set or claim state. */
export function matchesTask(task: Task, filter?: TaskFilter): boolean {
  if (filter?.project && task.project !== filter.project) return false
  if (filter?.chain && task.chain !== filter.chain) return false
  if (filter?.excludeChains?.length && task.chain !== undefined && filter.excludeChains.includes(task.chain)) return false
  if (filter?.status && task.status !== filter.status) return false
  if (filter?.statuses !== undefined && !filter.statuses.includes(task.status)) return false
  if (!matchesTagsFilter(task.tags, filter?.tags)) return false
  if (filter?.ids !== undefined && !filter.ids.includes(task.id)) return false
  if (filter?.claimSession && task.claim?.sessionId !== filter.claimSession) return false
  if (filter?.claimedOnly && !task.claim?.sessionId) return false
  return true
}

/** The incidents of one project, status, or tag set. */
export function matchesIncident(incident: Incident, filter?: IncidentFilter): boolean {
  if (filter?.project && incident.project !== filter.project) return false
  if (filter?.status && incident.status !== filter.status) return false
  if (!matchesTagsFilter(incident.tags, filter?.tags)) return false
  return true
}

/** The memories of the filter - every tag of the filter has to be on the memory. */
export function matchesMemory(memory: Memory, filter?: MemoryFilter): boolean {
  if (!matchesTagsFilter(memory.tags, filter?.tags)) return false
  if (filter?.kind && memory.kind !== filter.kind) return false
  if (filter?.since && memory.date < filter.since) return false
  if (filter?.until && memory.date > filter.until) return false
  if (filter?.supersedes && !(memory.supersedes ?? []).includes(filter.supersedes)) return false
  return true
}
