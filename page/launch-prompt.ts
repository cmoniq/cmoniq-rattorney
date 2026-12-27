import type { LaunchIdeId, LaunchOptionsResponse, LaunchTaskWarning, QueuedLaunchTask } from "./launch-types.js"
import type { TaskDetail, TaskOverviewItem } from "./types.js"

/** Convert an overview or detail task record into a compact launch-queue item. */
export function toQueuedTask(task: TaskOverviewItem | TaskDetail): QueuedLaunchTask {
  const unresolvedBlockersCount =
    "unresolvedBlockersCount" in task ? task.unresolvedBlockersCount : task.unresolvedBlockers.length
  return {
    id: task.id,
    shortId: task.shortId,
    title: task.title,
    project: task.project,
    status: task.status,
    ...(task.chain ? { chain: task.chain } : {}),
    ...(task.batch?.model ? { batchModel: task.batch.model } : {}),
    ...(task.claimActive ? { claimActive: true } : {}),
    ...(task.claimActive && task.claim?.sessionId ? { claimSessionId: task.claim.sessionId } : {}),
    ...(task.claimActive && task.claim?.leaseExpiresAt ? { claimLeaseExpiresAt: task.claim.leaseExpiresAt } : {}),
    ...(unresolvedBlockersCount > 0 ? { unresolvedBlockersCount } : {}),
  }
}

/** Whether two queued launch-task snapshots differ in any displayed or warning-relevant field. */
export function queuedTaskChanged(prev: QueuedLaunchTask, next: QueuedLaunchTask): boolean {
  return (
    next.title !== prev.title ||
    next.status !== prev.status ||
    next.project !== prev.project ||
    next.batchModel !== prev.batchModel ||
    next.claimActive !== prev.claimActive ||
    next.claimSessionId !== prev.claimSessionId ||
    next.claimLeaseExpiresAt !== prev.claimLeaseExpiresAt ||
    next.unresolvedBlockersCount !== prev.unresolvedBlockersCount
  )
}

/** Collect pre-launch claim and eligibility warnings for queued tasks before launching an IDE session. */
export function collectQueuedLaunchWarnings(tasks: readonly QueuedLaunchTask[]): readonly LaunchTaskWarning[] {
  const warnings: LaunchTaskWarning[] = []
  for (const task of tasks) {
    if (task.status === "backlog") {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "backlog",
        tone: "warn",
        chipLabel: "Backlog",
        message: `${task.shortId} is in backlog — claims are refused until its status is moved to open.`,
      })
    } else if (task.status === "blocked") {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "blocked",
        tone: "bad",
        chipLabel: "Blocked",
        message: `${task.shortId} is blocked — claims are refused until it is unblocked and moved to open.`,
      })
    }

    const unresolvedCount = task.unresolvedBlockersCount ?? 0
    if (unresolvedCount > 0) {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "predecessors",
        tone: "warn",
        chipLabel: `${unresolvedCount} blocker${unresolvedCount === 1 ? "" : "s"}`,
        message: `${task.shortId} waits on ${unresolvedCount} unresolved predecessor${unresolvedCount === 1 ? "" : "s"} — claims are refused until predecessors resolve.`,
      })
    }

    if (task.claimActive) {
      const holder = task.claimSessionId ? `session "${task.claimSessionId}"` : "another session"
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "claimed",
        tone: "bad",
        chipLabel: "Claimed",
        message: `${task.shortId} is already actively claimed by ${holder} — launching risks duplicate work.`,
      })
    }

    if (task.batchModel && task.status === "open" && !task.claimActive) {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "batch-race",
        tone: "warn",
        chipLabel: "Batch race",
        message: `${task.shortId} is an open batch task (${task.batchModel}) and stays unclaimed while the IDE boots — taskybara could claim it first.`,
      })
    }
  }
  return warnings
}

/** Pick the best initial model for an IDE from queued task batch models or quotapus recommendations. */
export function pickInitialModelForIde(
  ide: LaunchIdeId,
  options: LaunchOptionsResponse | undefined,
  selectedTasks: readonly QueuedLaunchTask[],
): string {
  const info = options?.ides.find((entry) => entry.id === ide)
  if (!info || info.models.length === 0) return ""
  const batchModel = selectedTasks.find((t) => t.batchModel)?.batchModel?.toLowerCase()
  if (batchModel) {
    const batchMatch = info.models.find(
      (m) => m.id.toLowerCase() === batchModel || m.id.toLowerCase().endsWith(`/${batchModel}`),
    )
    if (batchMatch) return batchMatch.id
  }
  const rec = options?.quotapus.recommended.find((r) => r.ide === ide)
  if (rec?.suggestedModel && info.models.some((m) => m.id === rec.suggestedModel)) {
    return rec.suggestedModel
  }
  return ""
}

function cleanLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
}

/**
 * Generate the default combined launch prompt in the browser.
 * Mirrors `src/ui/launch-args.ts#buildTaskLaunchPrompt` so the editable preview matches server launch text.
 */
export function buildCombinedPromptPreview(
  tasks: readonly QueuedLaunchTask[],
  extraInstructions?: string,
): string {
  if (tasks.length === 0) return ""
  const extra = extraInstructions?.trim()
  const extraSuffix = extra ? `\n\nAdditional instructions: ${extra}` : ""

  if (tasks.length === 1) {
    const task = tasks[0]!
    const cleanTitle = cleanLine(task.title)
    const chainPart = task.chain ? `, chain: ${task.chain}` : ""
    return (
      `Claim and work on rattorney task ${task.shortId} (${task.id}): "${cleanTitle}" ` +
      `(project: ${task.project}, status: ${task.status}${chainPart}). ` +
      `Start by inspecting the full task details with rattorney (get_task / rattorney task show ${task.shortId}), ` +
      `claim it if unclaimed, review its linked requirements and verification checks, and follow the project handbook.` +
      extraSuffix
    )
  }

  const lines = tasks.map((task, idx) => {
    const cleanTitle = cleanLine(task.title)
    const chainPart = task.chain ? `, chain: ${task.chain}` : ""
    return `${idx + 1}. ${task.shortId} (${task.id}): "${cleanTitle}" (project: ${task.project}, status: ${task.status}${chainPart})`
  })
  const shortList = tasks.map((task) => task.shortId).join(", ")
  return (
    `Work through these ${tasks.length} combined rattorney tasks in one coordinated session:\n` +
    `${lines.join("\n")}\n\n` +
    `Start by inspecting each task with rattorney (get_task / rattorney task show for ${shortList}), ` +
    `check dependencies between them, claim them cleanly, review linked requirements and verification checks, ` +
    `and follow the project handbook.` +
    extraSuffix
  )
}
