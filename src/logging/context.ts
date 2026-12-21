import { hostname } from "node:os"
import { withContext, type CorrelationKeys } from "@cmoniq/cmoniq-logging"

/**
 * The correlation keys of a run of rattorney.
 *
 * The family names the keys itself: the session key is `<host>:<id>`, the task key and the
 * request key are the ids as they are. A value that the family would not accept is left out
 * rather than guessed.
 */
function keysOf(parts: Partial<Record<"cmon_session" | "cmon_task" | "cmon_request", string>>): CorrelationKeys {
  const keys: Record<string, string> = {}
  const session = parts.cmon_session?.trim()
  if (session) keys.cmon_session = `${hostname()}:${session}`
  const task = parts.cmon_task?.trim()
  if (task) keys.cmon_task = task
  const request = parts.cmon_request?.trim()
  if (request) keys.cmon_request = request
  return keys
}

/** Runs the code inside the context of the session that asked for it. */
export function withSessionContext<T>(sessionId: string | undefined, fn: () => T): T {
  return withContext(keysOf({ cmon_session: sessionId }), fn)
}

/** Runs the code inside the context of the task it works on. */
export function withTaskContext<T>(taskId: string | undefined, fn: () => T): T {
  return withContext(keysOf({ cmon_task: taskId }), fn)
}

/** Runs the code inside the context of the request it belongs to. */
export function withRequestIdContext<T>(requestId: string | undefined, fn: () => T): T {
  return withContext(keysOf({ cmon_request: requestId }), fn)
}
