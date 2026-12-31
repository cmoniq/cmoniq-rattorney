import { type OutboxEntry } from "./outbox.js"
import type { OfflineCache } from "./cache.js"
import { isSameRecord } from "./records.js"

/**
 * Finish an applied write without losing a concurrent change made while the sync was in flight.
 *
 * If the outbox still holds the version that was sent, remove it. If a newer write landed
 * in the outbox before the remote server answered, keep it pending and advance its base revision to
 * the revision just written so the follow-up sync lands cleanly.
 */
export function finishApplied(
  cache: OfflineCache,
  entry: OutboxEntry,
  sent: unknown,
  boardRev: string | undefined,
  now: string,
): void {
  const current = cache.outbox.get(entry.db, entry.recordId)
  if (current && !isSameRecord(current.latest, sent)) {
    const { sent: _cleared, ...rest } = current
    cache.outbox.put({
      ...rest,
      ...(boardRev ? { base: boardRev } : {}),
      state: "pending",
      updatedAt: now,
    })
    return
  }
  cache.outbox.remove(entry.db, entry.recordId)
}
