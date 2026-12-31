import { createLogger, type Logger, type LoggerOptions } from "@cmoniq/cmoniq-logging"
import { createErrorOutputSink } from "./error-output-sink.js"

/** The name of the program in the family of the logs. */
const PROGRAM_NAME = "rattorney"

/** The file of the helpers that write the lines of the commands (`reportRefusal` and its kin). */
const OUTPUT_HELPERS = new URL("./output.js", import.meta.url).href

/** The file of the helpers that write the notices of the plugin (`reportPluginNotice`). */
const PLUGIN_NOTICE_HELPERS = new URL("../adapters/plugin-notice.js", import.meta.url).href

/** The file of the helper that writes the outcome line of a call. */
const OUTCOME_LINE_HELPERS = new URL("./outcome-line.js", import.meta.url).href

/** The file of the helper that writes structured IDE hook gate telemetry events. */
const GATE_TELEMETRY_HELPERS = new URL("./gate-telemetry.js", import.meta.url).href

let current: Logger | undefined

/**
 * The logger of a run of rattorney.
 *
 * The error output of the command is the sink of this program: it writes the message of a
 * line as it was given (the refusal texts carry their own verdict on the first line), and
 * the archive keeps the level and the fields. The outcome line of a call stays in the
 * archive - a command that answered prints nothing but its result.
 *
 * The helpers of `output.ts`, `plugin-notice.ts`, `outcome-line.ts` and `gate-telemetry.ts`
 * write the lines of the commands and of the plugin: they are skipped as the caller, so the
 * caller column names the code that refused or warned, not the helper.
 */
export function createRattorneyLogger(options: LoggerOptions = {}): Logger {
  return createLogger({
    name: PROGRAM_NAME,
    callerSkipPaths: [OUTPUT_HELPERS, PLUGIN_NOTICE_HELPERS, OUTCOME_LINE_HELPERS, GATE_TELEMETRY_HELPERS],
    ...options,
    // The console of the library is off: the sink of the error output takes its place, and
    // it leaves the outcome line of a call to the archive.
    console: false,
    sinks: [
      createErrorOutputSink(process.stderr, options.consoleLevel ?? options.level ?? "INFO"),
      ...(options.sinks ?? []),
    ],
  })
}

/** The logger of the running program; the run creates it when it writes its first line. */
export function getLogger(): Logger {
  current ??= createRattorneyLogger()
  return current
}

/**
 * Puts another logger in the place of the running one.
 *
 * A test uses it to give the run an archive of its own: the real archive of the machine is
 * never written by a test.
 */
export function setLogger(logger: Logger): void {
  current = logger
}

/** Closes the logger of the run; the archive of the run is complete afterwards. */
export function closeLogger(): void {
  current?.close()
  current = undefined
}
