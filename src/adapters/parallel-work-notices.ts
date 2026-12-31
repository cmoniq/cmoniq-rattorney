import type { Action } from "@cmoniq/cmoniq-ide-adapter"
import { listParallelClaims, parallelStartedNotice } from "../core/task-conflicts.js"
import type { Store } from "../store/types.js"
import type { SessionWarningStore } from "./session-warning-store.js"

/**
 * Take the notices for a session whose task runs beside a conflicting task that another session has
 * claimed (`SRQ-RAT-225`). A notice that is taken counts as given: every claim is told once.
 */
export async function takeParallelWorkNotices(
  store: Store,
  sessionId: string,
  warnings: SessionWarningStore,
): Promise<Action[]> {
  const notices: Action[] = []
  for (const { own, other } of await listParallelClaims(store, sessionId)) {
    const kind = `parallel:${own.id}:${other.id}:${other.claim?.attempt}` as const
    if (warnings.has(sessionId, kind)) continue
    warnings.mark(sessionId, kind)
    notices.push({ kind: "say", text: parallelStartedNotice(own, other) })
  }
  return notices
}
