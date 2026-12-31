import { classifyTask, isClosedTaskStatus, type TaskClassification } from "../core/task-classification.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import { summarizeVerification } from "../core/work-summary.js"
import type { TaskRef } from "./task-overview-types.js"

const MAX_OVERVIEW_CHECK_TITLES = 5
const MAX_OVERVIEW_CHECK_CHARS = 120

function compactCheckTitle(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim()
  if (normalized.length <= MAX_OVERVIEW_CHECK_CHARS) return normalized
  return `${normalized.slice(0, MAX_OVERVIEW_CHECK_CHARS - 1)}…`
}

/** Build an enriched compact `TaskRef` including verification progress and claim liveness (`SRQ-RAT-212`). */
export function buildEnrichedTaskRef(task: Task, classification?: TaskClassification): TaskRef {
  const verificationSummary =
    task.verification.length > 0 ? summarizeVerification(task.verification) : undefined
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    status: task.status,
    ...(classification ? { effectiveStatus: classification.effectiveStatus } : {}),
    ...(task.resolution ? { resolution: task.resolution } : {}),
    ...(verificationSummary ? { verificationSummary } : {}),
    ...(classification?.claimActive ? { claimActive: true } : {}),
  }
}

/** Resolve ordered predecessor `TaskRef` summaries for a task's `blockedBy` list. */
export function buildPredecessorRefs(
  task: Task,
  byId: ReadonlyMap<string, Task>,
  classifications: ReadonlyMap<string, TaskClassification> | undefined,
  nowMs: number,
): TaskRef[] {
  return task.blockedBy.map((predId) => {
    const found = byId.get(predId)
    if (found) {
      const cls = classifications?.get(found.id) ?? classifyTask(found, byId, nowMs)
      return buildEnrichedTaskRef(found, cls)
    }
    return {
      id: predId,
      shortId: deriveShortTaskId(predId),
      title: "(missing task)",
      status: "blocked",
      effectiveStatus: "blocked",
    }
  })
}

/** Collect bounded concise pending and failed verification check titles for unfinished tasks (`SRQ-RAT-212`). */
export function collectOverviewCheckTitles(
  task: Task,
): { readonly pendingChecks?: readonly string[]; readonly failedChecks?: readonly string[] } {
  if (isClosedTaskStatus(task.status) || task.verification.length === 0) return {}
  const pending: string[] = []
  const failed: string[] = []
  for (const item of task.verification) {
    if (item.status === "failed" && failed.length < MAX_OVERVIEW_CHECK_TITLES) {
      failed.push(compactCheckTitle(item.check))
    } else if (item.status === "pending" && pending.length < MAX_OVERVIEW_CHECK_TITLES) {
      pending.push(compactCheckTitle(item.check))
    }
  }
  return {
    ...(pending.length > 0 ? { pendingChecks: pending } : {}),
    ...(failed.length > 0 ? { failedChecks: failed } : {}),
  }
}
