import { parseHandoffAfterEpochMs } from "./element.js"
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
    ...(task.veto ? { vetoed: true, ...(task.veto.reason ? { vetoReason: task.veto.reason } : {}) } : {}),
    ...(task.handoff
      ? {
          handoff: {
            to: task.handoff.to,
            summary: task.handoff.summary,
            ...(task.handoff.host ? { host: task.handoff.host } : {}),
            ...(task.handoff.after ? { after: task.handoff.after } : {}),
          },
        }
      : {}),
    ...(task.delivery?.host ? { deliveryHost: task.delivery.host } : {}),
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
    next.unresolvedBlockersCount !== prev.unresolvedBlockersCount ||
    next.vetoed !== prev.vetoed ||
    next.vetoReason !== prev.vetoReason ||
    next.deliveryHost !== prev.deliveryHost ||
    (next.handoff?.to ?? "") !== (prev.handoff?.to ?? "") ||
    (next.handoff?.summary ?? "") !== (prev.handoff?.summary ?? "") ||
    (next.handoff?.host ?? "") !== (prev.handoff?.host ?? "") ||
    (next.handoff?.after ?? "") !== (prev.handoff?.after ?? "")
  )
}

/** Collect pre-launch claim and eligibility warnings for queued tasks before launching an IDE session (`SRQ-RAT-213`). */
export function collectQueuedLaunchWarnings(
  tasks: readonly QueuedLaunchTask[],
  localHost?: string,
  nowMs: number = Date.now(),
): readonly LaunchTaskWarning[] {
  const warnings: LaunchTaskWarning[] = []
  const currentHost = localHost?.trim()
  for (const task of tasks) {
    if (task.vetoed) {
      const reasonSuffix = task.vetoReason ? ` (${cleanLine(task.vetoReason)})` : ""
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "vetoed",
        tone: "bad",
        chipLabel: "Vetoed",
        message: `${task.shortId} carries a developer veto${reasonSuffix} — claims are refused until the veto is cleared.`,
      })
    }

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

    if (task.handoff?.to === "human") {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "human-handoff",
        tone: "bad",
        chipLabel: "Human handoff",
        message: `${task.shortId} is handed off to a human (${cleanLine(task.handoff.summary)}) — agent claims are refused unless --ignore-handoff is passed.`,
      })
    }

    const afterMs = parseHandoffAfterEpochMs(task.handoff?.after)
    if (afterMs !== undefined && afterMs > nowMs && task.handoff?.after) {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "handoff-wait",
        tone: "warn",
        chipLabel: "Handoff wait",
        message: `${task.shortId} carries a structured handoff scheduled for ${task.handoff.after} — claims are refused until due unless --ignore-handoff is passed.`,
      })
    }

    const targetHost = task.handoff?.host ?? task.deliveryHost
    if (currentHost && targetHost && targetHost !== currentHost) {
      warnings.push({
        taskId: task.id,
        shortId: task.shortId,
        kind: "host-mismatch",
        tone: "warn",
        chipLabel: `Host: ${targetHost}`,
        message: `${task.shortId} targets host "${targetHost}" while this UI runs on "${currentHost}".`,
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

/** Build the `/api/launch/options` URL including active task IDs for pre-start fit checks. */
export function buildLaunchOptionsUrl(force: boolean, taskIdsKey: string): string {
  const params = new URLSearchParams()
  if (force) params.set("refresh", "1")
  if (taskIdsKey) params.set("taskIds", taskIdsKey)
  const query = params.toString()
  return query ? `/api/launch/options?${query}` : "/api/launch/options"
}

/** Pick the preferred available IDE + model from fit alternatives, top quotapus advice, or first available IDE. */
export function pickDefaultLaunchSelection(
  payload: LaunchOptionsResponse,
  selectedTasks: readonly QueuedLaunchTask[],
): { readonly ide: LaunchIdeId; readonly model: string } | undefined {
  const fittingAlt = payload.quotapus.fit?.recommendedAlternatives.find(
    (alt) => alt.ide && payload.ides.some((i) => i.id === alt.ide && i.available),
  )
  const top = fittingAlt?.ide
    ? { ide: fittingAlt.ide, model: fittingAlt.suggestedModel }
    : payload.quotapus.topSuggestion
  if (top && payload.ides.some((i) => i.id === top.ide && i.available)) {
    return { ide: top.ide, model: top.model ?? pickInitialModelForIde(top.ide, payload, selectedTasks) }
  }
  const firstAvail = payload.ides.find((i) => i.available)
  return firstAvail ? { ide: firstAvail.id, model: pickInitialModelForIde(firstAvail.id, payload, selectedTasks) } : undefined
}

function cleanLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
}

function formatQueuedHandoffNote(task: QueuedLaunchTask): string {
  if (!task.handoff) return ""
  const hostPart = task.handoff.host ? ` @ ${task.handoff.host}` : ""
  const afterPart = task.handoff.after ? `, earliest resume: ${task.handoff.after}` : ""
  return ` Active structured handoff (to: ${task.handoff.to}${hostPart}${afterPart}): "${cleanLine(task.handoff.summary)}".`
}

export interface CombinedPromptOptions {
  readonly ignoreHandoff?: boolean
  readonly handoverOutcome?: string
}

/**
 * Generate the default combined launch prompt in the browser.
 * Mirrors `src/ui/launch-args.ts#buildTaskLaunchPrompt` so the editable preview matches server launch text.
 */
export function buildCombinedPromptPreview(
  tasks: readonly QueuedLaunchTask[],
  extraInstructions?: string,
  options: CombinedPromptOptions = {},
): string {
  if (tasks.length === 0) return ""
  const extra = extraInstructions?.trim()
  const outcome = options.handoverOutcome?.trim()
  const outcomeSuffix = outcome ? ` Human handover update: "${cleanLine(outcome)}".` : ""
  const extraSuffix = extra ? `\n\nAdditional instructions: ${extra}` : ""
  const claimDirective = options.ignoreHandoff
    ? "claim it with --ignore-handoff (ignoreHandoff: true)"
    : "claim it if unclaimed"
  const multiClaimDirective = options.ignoreHandoff
    ? "claim them with --ignore-handoff (ignoreHandoff: true)"
    : "claim them cleanly"

  if (tasks.length === 1) {
    const task = tasks[0]!
    const cleanTitle = cleanLine(task.title)
    const chainPart = task.chain ? `, chain: ${task.chain}` : ""
    const handoffPart = formatQueuedHandoffNote(task)
    return (
      `Claim and work on rattorney task ${task.shortId} (${task.id}): "${cleanTitle}" ` +
      `(project: ${task.project}, status: ${task.status}${chainPart}).` +
      handoffPart +
      outcomeSuffix +
      ` Start by inspecting the full task details with rattorney (get_task / rattorney task show ${task.shortId}), ` +
      `${claimDirective}, review its linked requirements and verification checks, and follow the project handbook.` +
      extraSuffix
    )
  }

  const lines = tasks.map((task, idx) => {
    const cleanTitle = cleanLine(task.title)
    const chainPart = task.chain ? `, chain: ${task.chain}` : ""
    const handoffInline = task.handoff
      ? ` [handoff -> ${task.handoff.to}${task.handoff.host ? ` @ ${task.handoff.host}` : ""}: "${cleanLine(task.handoff.summary)}"]`
      : ""
    return `${idx + 1}. ${task.shortId} (${task.id}): "${cleanTitle}" (project: ${task.project}, status: ${task.status}${chainPart})${handoffInline}`
  })
  const shortList = tasks.map((task) => task.shortId).join(", ")
  return (
    `Work through these ${tasks.length} combined rattorney tasks in one coordinated session:\n` +
    `${lines.join("\n")}\n\n` +
    `${outcome ? `Human handover update: "${cleanLine(outcome)}".\n\n` : ""}` +
    `Start by inspecting each task with rattorney (get_task / rattorney task show for ${shortList}), ` +
    `check dependencies between them, ${multiClaimDirective}, review linked requirements and verification checks, ` +
    `and follow the project handbook.` +
    extraSuffix
  )
}
