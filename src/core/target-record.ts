import { isClosedState, type MessageRecord } from "./model.js"
import type { Store } from "../store/types.js"

/**
 * Matches a timestamp-shaped request ID written with ISO-8601 punctuation (`:` and/or `.`)
 * instead of `makeStamp`'s hyphenated form, e.g. `2026-12-24T13:50:05-550Z_r1` or
 * `2026-12-24T13:50:05.550Z_r1`.
 */
const TIMESTAMP_REQUEST_ID_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2})[:-](\d{2})[:-](\d{2})[.-](\d{3}Z_r\d+)$/

/**
 * Normalize an ISO-punctuation variant of a timestamp request ID to the canonical hyphenated
 * `makeRequestId` form (`2026-12-24T13-50-05-550Z_r1`). Non-matching strings return trimmed
 * unchanged so unknown or malformed IDs continue to fail closed.
 */
export function normalizeRequestId(raw: string): string {
  const trimmed = raw.trim()
  const match = TIMESTAMP_REQUEST_ID_PATTERN.exec(trimmed)
  if (!match) return trimmed
  return `${match[1]}-${match[2]}-${match[3]}-${match[4]}`
}

/** Return the single unvalidated request ID of a record when unambiguous, otherwise undefined. */
export function resolveSingleUnvalidatedRequestId(record: MessageRecord | undefined): string | undefined {
  const unvalidated = (record?.requests ?? []).filter((r) => !r.validation)
  return unvalidated.length === 1 ? unvalidated[0].id : undefined
}

/**
 * The record a validation or a clarification is meant for, and the refusal when there is none.
 *
 * The lookup has two ways in - the request id the caller names, or the open record of the
 * session - and they fail for different reasons. The refusal used to merge them into "No open
 * message record found", which sent an agent after the state of a record when it had mistyped
 * the id. Each cause now has its own message: the value that was looked up, the request the
 * session really has open, and the way to name it.
 */

/** What the caller wanted to record on the record. */
export type TargetPurpose = "validation" | "clarification"

/** The record that was found, or the message that says why there is none. */
export type TargetRecordLookup =
  | { record: MessageRecord; requestId?: string; missing?: undefined }
  | { record?: undefined; requestId?: undefined; missing: string }

/**
 * Look up a request record by exact request ID first, then by canonical timestamp normalization
 * (e.g. `2026-12-24T13:50:05-550Z_r1` -> `2026-12-24T13-50-05-550Z_r1`). Returns both the record
 * and the matched canonical request ID, or `undefined` when no record holds the ID.
 */
export async function resolveRequestRecord(
  store: Store,
  rawRequestId: string | undefined,
): Promise<{ record: MessageRecord; requestId: string } | undefined> {
  const named = rawRequestId?.trim()
  if (!named) return undefined
  const exact = await store.findMessageByRequestId(named)
  if (exact) return { record: exact, requestId: named }
  const canonical = normalizeRequestId(named)
  if (canonical !== named) {
    const normalized = await store.findMessageByRequestId(canonical)
    if (normalized) return { record: normalized, requestId: canonical }
  }
  return undefined
}

/**
 * Whether the prompt of a message can govern the session (SRQ-RAT-177).
 *
 * A prompt of origin `user` or `unknown` governs; a record without an origin predates the
 * origin, when every prompt counted as the prompt of the developer.
 */
export function canGovern(record: MessageRecord): boolean {
  return record.origin !== "program"
}

/**
 * The messages of a session that the governing message is chosen from, in their order.
 *
 * A session without a message that can govern is governed by its latest message, so a session
 * that a program started is held to the request contract all the same.
 */
export function governingCandidates(records: readonly MessageRecord[]): readonly MessageRecord[] {
  const governing = records.filter(canGovern)
  return governing.length > 0 ? governing : records
}

/** The governing message of a session: the latest of its candidates. */
export function governingOf(records: readonly MessageRecord[]): MessageRecord | undefined {
  const candidates = governingCandidates(records)
  return candidates[candidates.length - 1]
}

/** Latest open (non-closed) message record among the governing candidates of a session, if any. */
export async function latestOpenRecord(store: Store, session: string): Promise<MessageRecord | undefined> {
  const records = governingCandidates(await store.listMessagesBySession(session))
  for (let i = records.length - 1; i >= 0; i--) {
    if (!isClosedState(records[i].state)) return records[i]
  }
  return undefined
}

/** Find the record of the request the caller names, or else the open record of the session. */
export async function findTargetRecord(
  store: Store,
  params: { session: string; requestId?: string; purpose: TargetPurpose },
): Promise<TargetRecordLookup> {
  const named = params.requestId?.trim()
  if (named) {
    const resolved = await resolveRequestRecord(store, named)
    if (resolved) return { record: resolved.record, requestId: resolved.requestId }
    const open = await latestOpenRecord(store, params.session)
    return { missing: unknownRequestMessage(named, params.session, open, params.purpose) }
  }
  const record = await latestOpenRecord(store, params.session)
  if (record) return { record }
  return { missing: await noOpenRecordMessage(store, params.session, params.purpose) }
}

/** The request ids a record carries, in its order. */
function requestIdsOf(record: MessageRecord | undefined): string[] {
  return (record?.requests ?? []).map((request) => request.id)
}

/** The refusal of a request id that no record carries. */
function unknownRequestMessage(
  requestId: string,
  session: string,
  open: MessageRecord | undefined,
  purpose: TargetPurpose,
): string {
  const ids = requestIdsOf(open)
  const lines = [`ERROR: no request ${requestId} in the records this checkout can read - the ${purpose} is not recorded.`]
  if (ids.length > 0) {
    lines.push(
      `The open request${ids.length === 1 ? "" : "s"} of session ${session}: ${ids.join(", ")}.`,
      `Name ${ids.length === 1 ? "it" : "one of them"} instead (the flag --request of the CLI, the field "request" of the tool).`,
    )
  } else {
    lines.push(`Session ${session} has no open request either: record the reading of the message first (the tool read_request).`)
  }
  lines.push(
    "While the remote server is down, a checkout reads only the requests recorded in it: a request recorded in another worktree is found only there.",
  )
  return lines.join("\n")
}

/** The refusal when the caller names no request and the session has no open one. */
async function noOpenRecordMessage(store: Store, session: string, purpose: TargetPurpose): Promise<string> {
  const records = await store.listMessagesBySession(session)
  const latest = records[records.length - 1]
  const lines = [`ERROR: session ${session} has no open request - the ${purpose} is not recorded.`]
  lines.push(
    latest
      ? `Its latest request ${requestIdsOf(latest).join(", ") || latest.id} is closed (state ${latest.state}).`
      : "No request of this session is in the records this checkout can read.",
    "Record the reading of the message first (the tool read_request), or name the request with --request.",
  )
  return lines.join("\n")
}
