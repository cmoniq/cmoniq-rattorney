import type { MessageRecord } from "../../core/model.js"
import type { MessageState } from "../../core/states.js"
import type { Incident, Task } from "../../core/work-model.js"
import type { Memory, MemoryFilter } from "../../core/memory-model.js"
import type { IncidentFilter, TaskFilter } from "../types.js"

/**
 * The filters of the listings, applied to the cached documents.
 *
 * The cache has to answer a listing exactly as the board would answer it, so the rules
 * live in one place and both use them.
 */

/** The records of one state, repository or common directory. */
export function matchesMessage(
  record: MessageRecord,
  filter?: { state?: MessageState; repo?: string; repoCommon?: string },
): boolean {
  if (filter?.state && record.state !== filter.state) return false
  if (filter?.repo && record.repo !== filter.repo) return false
  if (filter?.repoCommon && record.repoCommon !== filter.repoCommon) return false
  return true
}

/** The tasks of one project, chain, status set or ID set. */
export function matchesTask(task: Task, filter?: TaskFilter): boolean {
  if (filter?.project && task.project !== filter.project) return false
  if (filter?.chain && task.chain !== filter.chain) return false
  if (filter?.status && task.status !== filter.status) return false
  if (filter?.statuses !== undefined && !filter.statuses.includes(task.status)) return false
  if (filter?.ids !== undefined && !filter.ids.includes(task.id)) return false
  return true
}

/** The incidents of one project or status. */
export function matchesIncident(incident: Incident, filter?: IncidentFilter): boolean {
  if (filter?.project && incident.project !== filter.project) return false
  if (filter?.status && incident.status !== filter.status) return false
  return true
}

/** The memories of the filter - every tag of the filter has to be on the memory. */
export function matchesMemory(memory: Memory, filter?: MemoryFilter): boolean {
  if (filter?.tags?.length && !filter.tags.every((tag) => memory.tags.includes(tag))) return false
  if (filter?.since && memory.date < filter.since) return false
  if (filter?.until && memory.date > filter.until) return false
  if (filter?.supersedes && !(memory.supersedes ?? []).includes(filter.supersedes)) return false
  return true
}
