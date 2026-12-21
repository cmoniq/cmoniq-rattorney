/**
 * The messages that stop something, in the shape of write-good-error-messages.
 *
 * Every message carries the verdict on its first line, the cause with the values that were
 * given, the nearest match when the program can compute one, and the way out as a command
 * that works as printed.
 */

/** The parts of a message that stops something. */
export interface RefusalMessage {
  /** What did not happen, with its verdict. */
  verdict: string
  /** The values that were given and the place that was looked up. */
  cause: string
  /** The value that was probably meant, when the program can compute it. */
  nearest?: string
  /** The command that gets back onto the normal path. */
  wayOut?: string
  /** The rule the refusal enforces. */
  rule?: string
}

/** Builds the message from its parts, one part per line. */
export function refusalMessage(message: RefusalMessage): string {
  const parts = [message.verdict, message.cause, message.nearest, message.wayOut, message.rule]
  return parts.filter((part): part is string => part !== undefined && part.length > 0).join("\n")
}

/**
 * The refusal of a command that was called without the values it takes.
 *
 * The usage line is the way out: it is the command that works as printed.
 */
export function usageRefusal(command: string, usage: string): string {
  return refusalMessage({
    verdict: `REFUSED: rattorney ${command} was not given the arguments it needs.`,
    cause: "The command was called without the values it takes.",
    wayOut: `  ${usage}`,
  })
}

/** The refusal of a value that this command does not take. */
export function unknownValueRefusal(subject: string, value: string, known: string[]): string {
  return refusalMessage({
    verdict: `REFUSED: ${subject} "${value}" is not a value this command takes.`,
    cause: `Known values: ${known.join(", ")}.`,
  })
}

/** Prefixes of structured store ids that a caller may omit by mistake. */
const RECORD_ID_PREFIX = /^(?:inc:|task:|mem_)/

/** The refusal of a record that is not in the store. */
export function notFoundRefusal(
  subject: string,
  id: string,
  where: string,
  nearest?: string,
  wayOut?: string,
): string {
  return refusalMessage({
    verdict: `REFUSED: no ${subject} ${id} was found.`,
    cause: `Looked in ${where}.`,
    nearest: nearest === undefined ? undefined : `The nearest is ${nearest}.`,
    wayOut: wayOut === undefined ? undefined : `  ${wayOut}`,
  })
}

/** The refusal of a step that broke: the cause carries the values the error names. */
export function failedRefusal(action: string, cause: string): string {
  return refusalMessage({
    verdict: `ERROR: ${action} did not happen.`,
    cause,
  })
}

/** The refusal of a command that is missing a flag. */
export function missingFlagRefusal(command: string, flag: string, why: string, wayOut?: string): string {
  return refusalMessage({
    verdict: `REFUSED: rattorney ${command} needs ${flag}.`,
    cause: why,
    wayOut,
  })
}

/** The warning about something that went wrong but did not stop the run. */
export function warningMessage(action: string, cause: string): string {
  return `WARNING: ${action}\n${cause}`
}

/**
 * The note about what the run found on its way.
 *
 * A note says what is there, not what is missing: the run continues, so the note carries
 * no verdict of refusal - only the fact on the first line and the way on to act on it.
 */
export function noteMessage(fact: string, wayOut?: string): string {
  return wayOut === undefined ? `NOTE: ${fact}` : `NOTE: ${fact}\n${wayOut}`
}

/**
 * The record that was probably meant.
 *
 * The ids of the store are structured, so a typo shows up as a shared beginning: the answer
 * is the record whose id carries the beginning of the one that was asked for. A caller who
 * drops the prefix (`inc:`, `task:`, `mem_`) is matched against the part after the prefix
 * so the refusal still names the full id.
 */
export function nearestId(id: string, candidates: string[]): string | undefined {
  let nearest: string | undefined
  let longest = 0
  for (const candidate of candidates) {
    const stripped = candidate.replace(RECORD_ID_PREFIX, "")
    const shared = Math.max(
      commonPrefixLength(id, candidate),
      stripped !== candidate ? commonPrefixLength(id, stripped) : 0,
    )
    if (shared > longest) {
      longest = shared
      nearest = candidate
    }
  }
  return longest > 0 ? nearest : undefined
}

/** How many characters two values share at their beginning. */
function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length)
  let shared = 0
  while (shared < limit && left[shared] === right[shared]) shared += 1
  return shared
}
