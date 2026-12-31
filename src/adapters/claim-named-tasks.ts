import type { ReadingRequestInput } from "../core/engine.js"
import { classifyTask, loadPredecessorClosure } from "../core/task-classification.js"
import { WorkEngine } from "../core/work-engine.js"
import { isClaimActive } from "../core/work-model.js"
import { resolveTaskIds } from "../core/task-short-id.js"
import type { Store } from "../store/types.js"
import { inferClaimWorktree } from "../worktree/claimed-worktrees.js"

interface ClaimNamedTasksOptions {
  /** The environment that holds the focus state of the session. */
  readonly env?: NodeJS.ProcessEnv
  /** The checkout in which the worktree of the session is looked up. */
  readonly repoRoot?: string
}

/**
 * Claim the tasks that the requests of a saved reading name (`SRQ-RAT-222`).
 *
 * A request names the task it works on, so an open task that nobody has claimed is claimed for the
 * session right then. The reading is saved by now: a task that cannot be claimed is a line of the
 * answer and no failure of the reading.
 *
 * @returns one line per task, or nothing when the session holds every named task already.
 */
export async function claimNamedTasks(
  store: Store,
  sessionId: string,
  requests: readonly Pick<ReadingRequestInput, "taskId">[] | undefined,
  options: ClaimNamedTasksOptions = {},
): Promise<string | undefined> {
  const named = new Set<string>()
  for (const { taskId } of requests ?? []) {
    if (typeof taskId === "string" && taskId.trim()) named.add(taskId.trim())
  }
  const lines: string[] = []
  for (const taskId of named) {
    const line = await claimNamedTask(store, sessionId, taskId, options)
    if (line) lines.push(line)
  }
  return lines.length > 0 ? lines.join("\n") : undefined
}

async function claimNamedTask(
  store: Store,
  sessionId: string,
  named: string,
  options: ClaimNamedTasksOptions,
): Promise<string | undefined> {
  const notClaimed = (reason: string) => `Task ${named} is not claimed for this session: ${reason}`
  try {
    const [taskId] = await resolveTaskIds(store, [named])
    const task = (await store.getTask(taskId))?.value
    if (!task) return notClaimed("no such task exists.")
    const nowMs = Date.now()
    const holder = isClaimActive(task.claim, nowMs) ? task.claim?.sessionId : undefined
    if (holder === sessionId) return undefined
    if (holder) return notClaimed(`session ${holder} works on it.`)
    const { effectiveStatus, holdReasons } = classifyTask(task, await loadPredecessorClosure(store, [task]), nowMs, {
      sessionId,
    })
    if (effectiveStatus !== "open") {
      const held = holdReasons.length > 0 ? ` (${holdReasons.join(", ")})` : ""
      return notClaimed(`its status is ${effectiveStatus}${held}. Only an open task is claimed automatically.`)
    }
    const { worktree, branch } = inferClaimWorktree(sessionId, options.repoRoot)
    const res = await new WorkEngine(store, undefined, { env: options.env }).claimTask({
      taskId: task.id,
      sessionId,
      ...(worktree ? { worktree } : {}),
      ...(branch ? { branch } : {}),
    })
    if (!res.ok || !res.value?.claim) return notClaimed(res.detail ?? "the store did not accept the claim.")
    return `Task ${named} is now claimed for this session until ${res.value.claim.leaseExpiresAt}. To give it back, use release_task (CLI: rattorney task release ${named}).`
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err)
    return notClaimed(`the claim failed (${cause}). Claim it with claim_task before you work on it.`)
  }
}
