import type { Store } from "../store/types.js"
import { deriveShortTaskId, isShortTaskId, shortTaskHash } from "./task-short-id.js"
import type { Incident, Task, TaskStatus } from "./work-model.js"
import { summarizeIncident, type IncidentSummary } from "./work-summary.js"

/**
 * Non-blocking warnings when an incident resolves while linked remediation tasks remain unfinished
 * (SRQ-RAT-081, SRQ-RAT-168).
 */

/** Task statuses that represent unfinished active remediation work on a resolved incident. */
export const OPEN_REMEDIATION_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "open",
  "ongoing",
  "blocked",
])

/** One unfinished remediation task linked to a resolved incident. */
export interface OpenRemediationTaskWarning {
  readonly id: string
  readonly shortId: string
  readonly status: TaskStatus
  readonly title: string
  /** Concrete CLI way-out command to close the linked task once verified. */
  readonly wayOut: string
}

/** Incident summary enriched with unfinished remediation task warnings when present. */
export interface IncidentSummaryWithWarnings extends IncidentSummary {
  readonly openRemediationTasks?: readonly OpenRemediationTaskWarning[]
  readonly warning?: string
}

/**
 * Inspect `incident.remediationTaskIds` against the task store and return every linked task that
 * is still `open`, `ongoing`, or `blocked`.
 *
 * Best effort: missing task records or transient store read failures never block resolving the
 * incident.
 */
export async function findOpenRemediationTasks(
  store: Store,
  incident: Incident,
): Promise<OpenRemediationTaskWarning[]> {
  if (incident.remediationTaskIds.length === 0) return []

  const seen = new Set<string>()
  const warnings: OpenRemediationTaskWarning[] = []
  let cachedIds: string[] | undefined

  const allTaskIds = async (): Promise<string[]> => {
    if (cachedIds === undefined) {
      cachedIds = store.listTaskIds
        ? await store.listTaskIds()
        : (await store.listTasks()).map((doc) => doc.value.id)
    }
    return cachedIds
  }

  for (const rawId of incident.remediationTaskIds) {
    const trimmed = rawId.trim()
    if (!trimmed) continue
    try {
      let fullId: string | undefined = trimmed
      if (isShortTaskId(trimmed)) {
        const hex = trimmed.slice(2)
        const matches = (await allTaskIds()).filter((id) => shortTaskHash(id).startsWith(hex))
        fullId = matches.length === 1 ? matches[0] : undefined
      }
      const task = fullId ? (await store.getTask(fullId))?.value : undefined
      if (!task || seen.has(task.id)) continue
      seen.add(task.id)
      if (!OPEN_REMEDIATION_TASK_STATUSES.has(task.status)) continue
      const shortId = deriveShortTaskId(task.id)
      warnings.push({
        id: task.id,
        shortId,
        status: task.status,
        title: task.title,
        wayOut: `rattorney task close ${shortId}`,
      })
    } catch {
      // Non-blocking: a store read hiccup must never fail incident resolution.
    }
  }
  return warnings
}

/** Format a clear non-blocking warning naming every unfinished remediation task and its way-out. */
export function formatOpenRemediationTasksWarning(
  incidentId: string,
  tasks: readonly OpenRemediationTaskWarning[],
): string | undefined {
  if (tasks.length === 0) return undefined
  return [
    `WARNING: incident ${incidentId} was resolved while ${tasks.length} linked remediation task(s) remain unfinished:`,
    ...tasks.map((task) => `  - ${task.shortId} [${task.status}] ${task.title}`),
    "The way out: close each finished task once verified (or update its status):",
    ...tasks.map((task) => `  ${task.wayOut}   # or MCP close_task({ id: "${task.shortId}" })`),
  ].join("\n")
}

/** Build the compact incident summary, attaching open remediation task warnings only when present. */
export function summarizeIncidentWithWarnings(
  incident: Incident,
  openTasks: readonly OpenRemediationTaskWarning[],
): IncidentSummaryWithWarnings {
  const base = summarizeIncident(incident)
  const warning = formatOpenRemediationTasksWarning(incident.id, openTasks)
  if (!warning) return base
  return {
    ...base,
    openRemediationTasks: openTasks,
    warning,
  }
}
