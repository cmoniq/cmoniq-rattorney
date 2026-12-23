/**
 * CLI handlers for `rattorney telemetry` and `rattorney feedback` (SRQ-RAT-191).
 *
 * Delegates consent controls, allowlist pulse previews, and fail-closed redacted
 * feedback submission to `@cmoniq/cmoniq-config` and `@cmoniq/cmoniq-logging`.
 */
import {
  runFeedbackCliCommand,
  runTelemetryCliCommand,
  type TelemetryFetch,
} from "@cmoniq/cmoniq-config"
import { collectProblemEventCounts, redactText } from "@cmoniq/cmoniq-logging"
import { CLI_REFUSED } from "../logging/events.js"
import { causeOf, printResult, reportRefusal } from "../logging/output.js"
import { VERSION } from "./help.js"

const RATTORNEY_TOOL = "rattorney"

export interface TelemetryCliOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly baseUrl?: string
  readonly now?: Date | string
  readonly fetchImpl?: TelemetryFetch
  readonly generateId?: () => string
}

/** Execute `rattorney telemetry [status|preview|enable|mute|disable|reset-id] [--json]`. */
export function runTelemetryCommand(
  sub: string | undefined,
  rest: readonly string[],
  options: TelemetryCliOptions = {},
): number {
  const env = options.env ?? process.env
  const args = sub === undefined ? [...rest] : [sub, ...rest]
  try {
    const problemSummary = collectProblemEventCounts({ env, now: options.now })
    const result = runTelemetryCliCommand(args, {
      tool: RATTORNEY_TOOL,
      version: VERSION,
      env,
      baseUrl: options.baseUrl,
      now: options.now,
      topProblemEvents: problemSummary.topProblemEvents,
      generateId: options.generateId,
    })
    printResult(result.text)
    return 0
  } catch (err) {
    reportRefusal(err instanceof Error ? err.message : String(err), CLI_REFUSED, causeOf(err))
    return 2
  }
}

/** Execute `rattorney feedback [--rating 1-5] [--category <cat>] [--summary <text>] [--origin human|agent_assisted] [--dry-run|--send] [--json]`. */
export async function runFeedbackCommand(
  args: readonly string[],
  options: TelemetryCliOptions = {},
): Promise<number> {
  const env = options.env ?? process.env
  try {
    const result = await runFeedbackCliCommand(args, {
      tool: RATTORNEY_TOOL,
      version: VERSION,
      redact: redactText,
      env,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    })
    printResult(result.text)
    return 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    reportRefusal(message, CLI_REFUSED, causeOf(err))
    return message.startsWith("ERROR:") ? 1 : 2
  }
}
