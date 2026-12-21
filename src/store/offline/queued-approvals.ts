import { isQueuedApproval, type QueuedApproval } from "../types.js"
import type { OfflineCache } from "./cache.js"
import { collectUniqueOutboxItems } from "./outbox.js"

/**
 * The approvals that rattorney queued itself and that the board does not hold yet.
 *
 * An approval made while the board was down waits in the outbox of its checkout, so it is
 * found in every checkout of the machine and not only in the one that made it. The approval
 * rattorney holds is one rattorney holds whether or not it has reached the board yet
 * (SRQ-RAT-162).
 */
export function queuedApprovals(caches: readonly OfflineCache[]): QueuedApproval[] {
  return collectUniqueOutboxItems(caches, (entry) => entry.op === "ledger", ["approvals"])
    .map(({ entry }) => entry.latest)
    .filter((latest): latest is QueuedApproval => isQueuedApproval(latest))
}
