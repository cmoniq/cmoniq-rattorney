import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { isClaimActive, isTerminalStatus, type Task } from "../core/work-model.js"

/**
 * In-memory registry of run-issued `work` bearer tokens (`SRQ-RAT-199`, `SRQ-RAT-203`).
 *
 * Each token is bound strictly to one claimed task `(taskId, sessionId, attempt)` and
 * stored only as its SHA-256 digest. Matching compares against every stored digest in
 * constant time without short-circuiting, and callers verify live claim validity against
 * the store on every request so release, close, expiry, or re-claim invalidates the token
 * immediately.
 */

export interface WorkTokenBinding {
  readonly hash: Buffer
  readonly taskId: string
  readonly sessionId: string
  readonly attempt: number
  readonly issuedAt: string
}

export interface MintWorkTokenInput {
  readonly taskId: string
  readonly sessionId: string
  readonly attempt: number
  readonly issuedAt: string
}

/** Whether the stored task still satisfies a `work` token's bound active claim. */
export function isWorkTokenBindingActive(
  task: Task | undefined,
  binding: WorkTokenBinding,
  nowMs: number,
): boolean {
  if (!task || isTerminalStatus(task.status)) return false
  const claim = task.claim
  if (!claim || !isClaimActive(claim, nowMs)) return false
  return claim.sessionId === binding.sessionId && claim.attempt === binding.attempt
}

/** Registry managing active run-issued `work` bearer tokens for one HTTP service instance. */
export class WorkTokenRegistry {
  private readonly entries = new Map<string, WorkTokenBinding>()

  /** Mint a fresh 256-bit `work` token bound to `(taskId, sessionId, attempt)`. */
  mint(input: MintWorkTokenInput): { readonly token: string; readonly binding: WorkTokenBinding } {
    const issued = randomBytes(32).toString("hex")
    const hash = createHash("sha256").update(issued).digest()
    const key = hash.toString("hex")
    const binding: WorkTokenBinding = {
      hash,
      taskId: input.taskId,
      sessionId: input.sessionId,
      attempt: input.attempt,
      issuedAt: input.issuedAt,
    }
    this.entries.set(key, binding)
    return { token: issued, binding }
  }

  /** Find a matching binding for `givenHash` by scanning every entry in constant time. */
  matchHash(givenHash: Buffer): WorkTokenBinding | undefined {
    let matched: WorkTokenBinding | undefined
    for (const entry of this.entries.values()) {
      if (timingSafeEqual(givenHash, entry.hash)) {
        matched = entry
      }
    }
    return matched
  }

  /** Immediately remove one expired, released, or superseded `work` token binding. */
  revokeHash(hash: Buffer): void {
    this.entries.delete(hash.toString("hex"))
  }

  /** Number of currently tracked `work` tokens (useful for diagnostics and tests). */
  get size(): number {
    return this.entries.size
  }
}
