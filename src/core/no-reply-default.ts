/**
 * Opt-in passive dead-man switch (`onNoReply`) for `judgement-needed` and blocking-question
 * requests (`SRQ-RAT-217`).
 *
 * Purely passive: expiring a default only concludes the request via `recordDecision()` with
 * its declared `kind` and `reason` (never committing, landing, closing tasks, editing files,
 * or waking an LLM turn).
 */

/** Maximum trimmed character length of `onNoReply.reason`. */
export const NO_REPLY_REASON_MAX_LENGTH = 240

/** Minimum allowed idle expiry window in hours (`onNoReply.afterHours`). */
export const NO_REPLY_AFTER_HOURS_MIN = 1

/** Maximum allowed idle expiry window in hours (`onNoReply.afterHours`, 30 days). */
export const NO_REPLY_AFTER_HOURS_MAX = 720

/** Recognized keys of an `onNoReply` payload across CLI, MCP, and engine. */
export const ALLOWED_NO_REPLY_KEYS = ["kind", "reason", "onSessionEnd", "afterHours"] as const

const ALLOWED_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_NO_REPLY_KEYS)

/** Automatic trigger that concluded a request carrying a `no-reply default`. */
export type NoReplyTrigger = "session-end" | "idle-timeout"

/** Passive automatic decision triggers surfaced once on the next prompt (`SRQ-RAT-217`, `SRQ-RAT-228`, `SRQ-RAT-232`). */
export type PassiveDecisionTrigger = NoReplyTrigger | "session-end-unvalidated" | "task-transition"

/** Raw input shape supplied by `validate_request` / `clarify_request` / CLI `--on-no-reply`. */
export interface NoReplyDefaultInput {
  readonly kind: "accepted" | "superseded"
  readonly reason: string
  readonly onSessionEnd?: boolean
  readonly afterHours?: number
}

/** Normalized `no-reply default` persisted on a `RequestEntry` (`SRQ-RAT-217`). */
export interface NoReplyDefault {
  readonly kind: "accepted" | "superseded"
  readonly reason: string
  readonly onSessionEnd: boolean
  readonly afterHours?: number
  readonly armedAt: string
}

/** Validate and normalize an opt-in `onNoReply` input object. */
export function parseNoReplyDefault(
  raw: unknown,
  armedAtIso: string,
): { readonly ok: true; readonly value: NoReplyDefault } | { readonly ok: false; readonly message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      message: 'Invalid "onNoReply": expected an object { kind: "accepted"|"superseded", reason: "...", onSessionEnd?: boolean, afterHours?: 1..720 }.',
    }
  }
  const obj = raw as Record<string, unknown>
  const unknownKeys = Object.keys(obj).filter((k) => !ALLOWED_KEY_SET.has(k))
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      message: `Invalid "onNoReply": unknown key(s) ${unknownKeys.join(", ")}. Allowed keys: ${ALLOWED_NO_REPLY_KEYS.join(", ")}.`,
    }
  }

  const kind = obj.kind
  if (kind !== "accepted" && kind !== "superseded") {
    return {
      ok: false,
      message: 'Invalid "onNoReply.kind": must be "accepted" or "superseded".',
    }
  }

  if (typeof obj.reason !== "string") {
    return {
      ok: false,
      message: 'Invalid "onNoReply.reason": must be a non-empty string.',
    }
  }
  if (obj.reason.includes("\0")) {
    return {
      ok: false,
      message: 'Invalid "onNoReply.reason": NUL bytes are not allowed.',
    }
  }
  const reason = obj.reason.trim()
  if (reason.length === 0 || reason.length > NO_REPLY_REASON_MAX_LENGTH) {
    return {
      ok: false,
      message: `Invalid "onNoReply.reason": must be 1..${NO_REPLY_REASON_MAX_LENGTH} characters (trimmed).`,
    }
  }

  let onSessionEnd = true
  if (obj.onSessionEnd !== undefined) {
    if (typeof obj.onSessionEnd !== "boolean") {
      return {
        ok: false,
        message: 'Invalid "onNoReply.onSessionEnd": must be a boolean.',
      }
    }
    onSessionEnd = obj.onSessionEnd
  }

  let afterHours: number | undefined
  if (obj.afterHours !== undefined) {
    if (
      typeof obj.afterHours !== "number" ||
      !Number.isInteger(obj.afterHours) ||
      obj.afterHours < NO_REPLY_AFTER_HOURS_MIN ||
      obj.afterHours > NO_REPLY_AFTER_HOURS_MAX
    ) {
      return {
        ok: false,
        message: `Invalid "onNoReply.afterHours": must be an integer between ${NO_REPLY_AFTER_HOURS_MIN} and ${NO_REPLY_AFTER_HOURS_MAX}.`,
      }
    }
    afterHours = obj.afterHours
  }

  if (!onSessionEnd && afterHours === undefined) {
    return {
      ok: false,
      message: 'Invalid "onNoReply": at least one trigger must be active (set onSessionEnd: true or afterHours: 1..720).',
    }
  }

  return {
    ok: true,
    value: {
      kind,
      reason,
      onSessionEnd,
      ...(afterHours !== undefined ? { afterHours } : {}),
      armedAt: armedAtIso,
    },
  }
}

/** Parse the CLI `--on-no-reply '<json>'` flag value strictly. */
export function parseNoReplyJsonFlag(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, message: `Invalid JSON in --on-no-reply: ${detail}` }
  }
}

/** Structural comparison of two optional `onNoReply` inputs for batch validation deduplication. */
export function equalNoReplyInputs(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return true
  const pa = parseNoReplyDefault(a, "2000-01-01T00:00:00.000Z")
  const pb = parseNoReplyDefault(b, "2000-01-01T00:00:00.000Z")
  if (!pa.ok || !pb.ok) return JSON.stringify(a) === JSON.stringify(b)
  return (
    pa.value.kind === pb.value.kind &&
    pa.value.reason === pb.value.reason &&
    pa.value.onSessionEnd === pb.value.onSessionEnd &&
    pa.value.afterHours === pb.value.afterHours
  )
}

/** Short human-readable summary of a `no-reply default` for reply checklists and notices. */
export function formatNoReplyDefaultSummary(def: NoReplyDefault): string {
  const triggers: string[] = []
  if (def.onSessionEnd) triggers.push("session close")
  if (def.afterHours !== undefined) triggers.push(`${def.afterHours}h idle`)
  return `${def.kind} on ${triggers.join(" or ")} (${def.reason})`
}
