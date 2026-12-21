import type { LogEvent, LogSink, LogThreshold, WritableLike } from "@cmoniq/cmoniq-logging"
import { CALL_EVENTS } from "./events.js"

/**
 * The sink that puts the texts of the run on the error output.
 *
 * The console of the library stays off: the error output of a command belongs to the
 * command, and a second console would put the lines of the log between the result and the
 * refusal. The sink writes the message of a line as it was given (the refusal texts carry
 * their own verdict on the first line) and leaves the outcome line of a call alone: that
 * line belongs to the archive, and a command that answered prints nothing but its result.
 */
export function createErrorOutputSink(
  stream: WritableLike = process.stderr,
  minLevel: LogThreshold = "INFO",
): LogSink {
  return {
    name: "console",
    minLevel,
    write(event: LogEvent): void {
      if (event.event?.startsWith(CALL_EVENTS)) return
      stream.write(event.message.endsWith("\n") ? event.message : `${event.message}\n`)
    },
  }
}
