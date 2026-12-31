import type { Store } from "../store/types.js"
import { DEFAULT_LEASE_MS, type Task, type TaskClaim } from "./work-model.js"
import { writeTask } from "./work-store.js"

/**
 * The length of the lease of a claim, as the claim or its latest renewal named it.
 *
 * A claim of an older release carries no length. The span from the claim to the expiry is no
 * substitute: the moment of the claim stands still, so that span grows with every renewal.
 */
export function leaseLengthMs(claim: TaskClaim): number {
  return claim.leaseMs ?? DEFAULT_LEASE_MS
}

/**
 * The moment from which an action of the session renews the lease: less than half of it is left.
 * A lease whose end cannot be read is due at once.
 */
function renewalDueMs(claim: TaskClaim): number {
  const expiry = Date.parse(claim.leaseExpiresAt)
  return Number.isNaN(expiry) ? Number.NEGATIVE_INFINITY : expiry - leaseLengthMs(claim) / 2
}

/**
 * Renew the leases of the ongoing tasks of a session that is at work (SRQ-RAT-215).
 *
 * A lease that ran out comes back as well: while the claim still names the session, no other
 * session has claimed the task. The attempt token stays, because the holder stays the same.
 *
 * Returns the moment after which the next renewal is due, or `undefined` without a claimed task.
 */
export async function renewSessionLeases(store: Store, sessionId: string, nowMs: number): Promise<number | undefined> {
  const docs = await store.listTasks({ status: "ongoing", claimSession: sessionId })
  // While the remote server is down a write waits in the outbox as a copy of the whole task, and that
  // copy would meet the changes of other sessions after the outage. The lease waits instead.
  if ((store as { readonly degraded?: boolean }).degraded === true) return undefined
  let nextDueMs: number | undefined
  for (const { value: task, rev } of docs) {
    if (task.status !== "ongoing" || task.claim?.sessionId !== sessionId) continue
    let claim = task.claim
    if (nowMs > renewalDueMs(claim)) {
      claim = { ...claim, leaseExpiresAt: new Date(nowMs + leaseLengthMs(claim)).toISOString(), leaseMs: leaseLengthMs(claim) }
      const next: Task = { ...task, claim, updatedAt: new Date(nowMs).toISOString() }
      const written = await writeTask(store, next, rev, { before: task, sessionId })
      // Another writer was faster: the next action reads the task again.
      if (!written.ok) return nowMs
    }
    nextDueMs = Math.min(nextDueMs ?? Number.POSITIVE_INFINITY, renewalDueMs(claim))
  }
  return nextDueMs
}
