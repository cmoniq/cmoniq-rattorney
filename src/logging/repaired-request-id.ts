import { REQUEST_ID_REPAIRED } from "./events.js"
import { getLogger } from "./logger.js"

/** Report a request id that a tool accepted only after it repaired the spelling of the time part. */
export function reportRepairedRequestId(sessionId: string, tool: string, given: string, used: string): void {
  if (given.trim() === used) return
  getLogger().warn(REQUEST_ID_REPAIRED, { session_id: sessionId, tool, given: given.trim(), used })
}
