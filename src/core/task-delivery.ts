import { isClaimActive, type Task } from "./work-model.js"
import type { WriteOptions } from "./work-outcome.js"

/** A checkpoint belongs to the task, even after its lease ends. */
export interface TaskDelivery {
  next: "implement" | "verify" | "land" | "activate" | "close"
  branch: string
  worktree: string
  /** Optional worker host identifier owning host-bound delivery stages (SRQ-RAT-185). */
  host?: string
  headSha?: string
  landedSha?: string
  /** Only a failed Wotter refresh can be replayed automatically. */
  retryRefresh?: boolean
  /** The remote must be checked before attempting another publication. */
  unknown?: boolean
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
  const sha = (v: unknown) => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
  if ((d.next !== "implement" || d.headSha !== undefined) && !sha(d.headSha))
    return "Delivery needs a full head SHA."
  const landed = d.next === "activate" || d.next === "close"
  if (landed ? !sha(d.landedSha) : d.landedSha !== undefined)
    return "Only activation and closure require a landed SHA."
  if (d.retryRefresh !== undefined && (d.next !== "activate" || typeof d.retryRefresh !== "boolean"))
    return "Refresh retry requires activation."
  if (d.unknown !== undefined && (d.next !== "land" || typeof d.unknown !== "boolean"))
    return "Uncertain publication requires the land stage."
  return undefined
}
