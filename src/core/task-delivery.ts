import type { Store } from "../store/types.js"
import { isShortTaskId, resolveShortTaskId } from "./task-short-id.js"
import { nowIso } from "./work-clock.js"
import { isClaimActive, type Task } from "./work-model.js"
import type { WorkOutcome, WriteOptions } from "./work-outcome.js"
import { writeTask } from "./work-store.js"

/** Full lowercase SHA-1 (40 hex) or SHA-256 (64 hex) git commit hash. */
const FULL_COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

/** Whether `value` is a valid full lowercase git commit SHA. */
export function isFullCommitSha(value: unknown): value is string {
  return typeof value === "string" && FULL_COMMIT_SHA_RE.test(value)
}

/** Optional pull-request metadata recorded when commits reached base via a merged PR (`SRQ-RAT-205`). */
export interface MergedPrMetadata {
  number?: number
  mergedAt?: string
}

/** A checkpoint belongs to the task, even after its lease ends. */
export interface TaskDelivery {
  next: "implement" | "verify" | "land" | "activate" | "close"
  branch: string
  worktree: string
  /** Optional worker host identifier owning host-bound delivery stages (SRQ-RAT-185). */
  host?: string
  headSha?: string
  landedSha?: string
  /** Ordered list of all landed commit SHAs on the base branch, oldest first (SRQ-RAT-205). */
  landedCommits?: string[]
  /** Pull-request merge metadata when recorded from a merged pull request (SRQ-RAT-205). */
  mergedPr?: MergedPrMetadata
  /** How a post-land delivery record was created outside explicit pre-land checkpointing. */
  recordedBy?: "land" | "pr-merge"
  /** Only a failed Wotter refresh can be replayed automatically. */
  retryRefresh?: boolean
  /** The remote must be checked before attempting another publication. */
  unknown?: boolean
}

/** Deep-copy a TaskDelivery object so callers cannot mutate stored arrays or nested objects. */
export function cloneTaskDelivery(delivery: TaskDelivery): TaskDelivery {
  return {
    ...delivery,
    ...(delivery.landedCommits ? { landedCommits: [...delivery.landedCommits] } : {}),
    ...(delivery.mergedPr ? { mergedPr: { ...delivery.mergedPr } } : {}),
  }
}

/**
 * Validate `landedCommits` (oldest-first full commit SHAs) against `landedSha` (`SRQ-RAT-205`).
 *
 * Refuses non-arrays, empty lists, non-SHA entries, duplicate SHAs, or lists not ending in `landedSha`.
 */
export function validateLandedCommits(
  landedCommits: unknown,
  landedSha: string | undefined,
): string | undefined {
  if (!Array.isArray(landedCommits) || landedCommits.length === 0) {
    return "Delivery landedCommits must be a non-empty array of full commit SHAs."
  }
  const seen = new Set<string>()
  for (const entry of landedCommits) {
    if (!isFullCommitSha(entry)) {
      return `Delivery landedCommits contains invalid commit SHA ${JSON.stringify(entry)}.`
    }
    if (seen.has(entry)) {
      return `Delivery landedCommits contains duplicate commit SHA ${entry}.`
    }
    seen.add(entry)
  }
  if (!isFullCommitSha(landedSha) || landedCommits[landedCommits.length - 1] !== landedSha) {
    return "Delivery landedCommits must end with landedSha."
  }
  return undefined
}

export function deliveryRefusal(task: Task, d: TaskDelivery, opts: WriteOptions | undefined, now: number): string | undefined {
  const claim = task.claim
  if (!claim || !isClaimActive(claim, now) || opts?.sessionId !== claim.sessionId || opts.attempt !== claim.attempt)
    return "A delivery checkpoint needs the current session and live lease attempt."
  if (!d || typeof d !== "object" || !["implement", "verify", "land", "activate", "close"].includes(d.next))
    return "Unknown delivery stage."
  if (typeof d.branch !== "string" || !d.branch.trim() || typeof d.worktree !== "string" || !d.worktree.trim())
    return "Delivery needs a branch and worktree."
  if (d.branch !== claim.branch || d.worktree !== claim.worktree)
    return "Delivery must refer to the claimed branch and worktree."
  if (d.host !== undefined && (typeof d.host !== "string" || !d.host.trim()))
    return "Delivery host must be a non-empty string."
  if ((d.next !== "implement" || d.headSha !== undefined) && !isFullCommitSha(d.headSha))
    return "Delivery needs a full head SHA."
  const landed = d.next === "activate" || d.next === "close"
  if (landed ? !isFullCommitSha(d.landedSha) : d.landedSha !== undefined)
    return "Only activation and closure require a landed SHA."
  if (d.landedCommits !== undefined) {
    if (!landed) return "Only activation and closure may record landedCommits."
    const commitsError = validateLandedCommits(d.landedCommits, d.landedSha)
    if (commitsError) return commitsError
  }
  if (d.retryRefresh !== undefined && (d.next !== "activate" || typeof d.retryRefresh !== "boolean"))
    return "Refresh retry requires activation."
  if (d.unknown !== undefined && (d.next !== "land" || typeof d.unknown !== "boolean"))
    return "Uncertain publication requires the land stage."
  return undefined
}

/** Input for recording base-branch commits of a merged pull request on a task (`SRQ-RAT-205`). */
export interface RecordMergedDeliveryInput {
  readonly taskId: string
  readonly landedCommits: readonly unknown[]
  readonly landedSha?: string
  readonly branch?: string
  readonly worktree?: string
  readonly headSha?: string
  readonly prNumber?: number
  readonly sessionId?: string
  readonly now?: Date
}

/**
 * Record the ordered oldest-first base-branch commits of a merged pull request on a task (`SRQ-RAT-205`).
 *
 * Works after merge (merge commit, rebase, or squash) without requiring an active lease or local
 * clone on the rattorney server, while enforcing strict SHA and tail-matching validation.
 */
export async function recordMergedPrDelivery(
  store: Store,
  input: RecordMergedDeliveryInput,
): Promise<WorkOutcome<Task>> {
  const effectiveLandedSha =
    input.landedSha !== undefined
      ? input.landedSha
      : Array.isArray(input.landedCommits) &&
          input.landedCommits.length > 0 &&
          typeof input.landedCommits[input.landedCommits.length - 1] === "string"
        ? (input.landedCommits[input.landedCommits.length - 1] as string)
        : undefined
  const commitsError = validateLandedCommits(input.landedCommits, effectiveLandedSha)
  if (commitsError) {
    return { ok: false, reason: "invalid-target", detail: commitsError }
  }
  if (input.headSha !== undefined && !isFullCommitSha(input.headSha)) {
    return { ok: false, reason: "invalid-target", detail: "Delivery headSha must be a full commit SHA." }
  }
  if (input.prNumber !== undefined && (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1)) {
    return { ok: false, reason: "invalid-target", detail: "Merged pull request number must be a positive integer." }
  }

  let stored = await store.getTask(input.taskId)
  if (!stored && isShortTaskId(input.taskId)) {
    const docs = await store.listTasks()
    const resolved = resolveShortTaskId(
      docs.map((doc) => doc.value),
      input.taskId,
    )
    if (resolved.ok && resolved.id) {
      stored = await store.getTask(resolved.id)
    } else if (!resolved.ok && resolved.message?.includes("names ")) {
      return { ok: false, reason: "conflict", detail: resolved.message }
    }
  }
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${input.taskId} does not exist.` }
  }

  const task = stored.value
  const prev = task.delivery
  const commits = [...(input.landedCommits as string[])]
  const landedSha = effectiveLandedSha as string
  const stamp = nowIso(input.now)
  const nextDelivery: TaskDelivery = {
    ...(prev ? cloneTaskDelivery(prev) : {}),
    next: "close",
    branch: input.branch?.trim() || prev?.branch || task.branch || "pr-merge",
    worktree: input.worktree?.trim() || prev?.worktree || task.worktree || "remote-pr",
    headSha: input.headSha ?? prev?.headSha ?? landedSha,
    landedSha,
    landedCommits: commits,
    mergedPr: {
      ...(prev?.mergedPr ?? {}),
      ...(input.prNumber !== undefined ? { number: input.prNumber } : {}),
      mergedAt: stamp,
    },
    recordedBy: prev?.recordedBy ?? "pr-merge",
  }
  const next: Task = {
    ...task,
    delivery: nextDelivery,
    updatedAt: stamp,
  }
  return await writeTask(store, next, stored.rev, { before: task, sessionId: input.sessionId })
}
