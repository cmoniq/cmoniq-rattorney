import type { LogFields } from "@cmoniq/cmoniq-logging"
import { causeOf, reportNote, reportWarning } from "../logging/output.js"
import { PLUGIN_FAIL_OPEN, PLUGIN_NOTED, PLUGIN_WARNED } from "../logging/events.js"

/**
 * The notice of the plugin reaches the stderr of the host and the archive of the run.
 *
 * The fields name what the notice is about, so a reader of the archive finds the session
 * the notice went to.
 */
export function reportPluginNotice(text: string, fields?: LogFields): void {
  reportWarning(text, PLUGIN_WARNED, undefined, fields)
}

/**
 * A note of the plugin to the agent, such as the countdown of the reads: it is part of the
 * normal work, so it is INFO - a WARN would mark the archive of every session for a person.
 */
export function reportPluginNote(text: string, fields?: LogFields): void {
  reportNote(text, PLUGIN_NOTED, fields)
}

/**
 * The notice of a fail-open path: the plugin keeps working, and the reason is written down.
 *
 * The reason goes into the log of the plugin and into the archive of the run, so a later
 * reader finds the cause of the gap the plugin left open.
 */
export function pluginWarnFailOpen(
  where: string,
  err: unknown,
  safeLog: (line: string) => void,
): string {
  const msg = err instanceof Error ? err.message : String(err)
  const notice = `[rattorney] WARNING (${where}, fail-open): ${msg}`
  safeLog(`rattorney: fail-open where=${where} err=${msg}`)
  reportWarning(notice, PLUGIN_FAIL_OPEN, causeOf(err))
  return notice
}
