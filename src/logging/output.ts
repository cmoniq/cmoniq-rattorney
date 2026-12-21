import type { LogFields } from "@cmoniq/cmoniq-logging"
import { getLogger } from "./logger.js"

/**
 * Writes the result of a command to stdout.
 *
 * The result is what the caller asked for; it travels to stdout, never to the archive.
 */
export function printResult(text: string): void {
  getLogger().cprint("INFO", text)
}

/**
 * The cause of a line: a thrown value that is not an error still becomes one.
 *
 * The archive reads the cause as an error (name, message, code, cause chain), so a thrown
 * string must not reach it as a string.
 */
export function causeOf(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Reports a refusal: the command did not do what it was asked, and the line names the step.
 *
 * The message is the text the caller reads (it carries the verdict on its first line), the
 * event names the step in the archive, and the cause travels as the error of the line.
 */
export function reportRefusal(message: string, event: string, cause?: Error): void {
  getLogger().error(message, cause === undefined ? { event } : { event, err: cause })
}

/**
 * Reports a warning: the command did what it was asked, but something is off.
 *
 * A warning says what continues anyway - the caller reads the message, the archive keeps the
 * step, the cause and the fields that name what the warning is about.
 */
export function reportWarning(
  message: string,
  event: string,
  cause?: Error,
  fields?: LogFields,
): void {
  getLogger().warn(message, {
    event,
    ...(cause === undefined ? {} : { err: cause }),
    ...fields,
  })
}

/**
 * Reports a note of the run: the command did what it was asked, and the note says more.
 *
 * A note travels to the error output, because the stdout of the command belongs to the
 * command it wraps (SRQ-RFL-004). The archive keeps the note as an ordinary line.
 */
export function reportNote(message: string, event: string, fields?: LogFields): void {
  getLogger().info(message, { event, ...fields })
}
