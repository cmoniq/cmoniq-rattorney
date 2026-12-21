/**
 * Canonical state vocabulary for request-contract-attorney.
 *
 * Message states describe the lifecycle of one user message (which may raise 0..n requests).
 * Request states describe the lifecycle of an individual request within a message.
 */

export const STATE_READING = "reading" as const
export const STATE_WORKING = "working" as const
export const STATE_BLOCKED = "blocked" as const
export const STATE_QUESTION = "question" as const
export const STATE_VALIDATED = "validated" as const
export const STATE_UNVALIDATED = "unvalidated" as const
export const STATE_REPORTED = "reported" as const
export const STATE_ACCEPTED = "accepted" as const
export const STATE_SUPERSEDED = "superseded" as const
export const STATE_COMPLETE = "complete" as const

export type MessageState =
  | typeof STATE_READING
  | typeof STATE_WORKING
  | typeof STATE_BLOCKED
  | typeof STATE_QUESTION
  | typeof STATE_VALIDATED
  | typeof STATE_UNVALIDATED
  | typeof STATE_REPORTED
  | typeof STATE_ACCEPTED
  | typeof STATE_SUPERSEDED
  | typeof STATE_COMPLETE

export const MESSAGE_STATES: readonly MessageState[] = [
  STATE_READING,
  STATE_WORKING,
  STATE_BLOCKED,
  STATE_QUESTION,
  STATE_VALIDATED,
  STATE_UNVALIDATED,
  STATE_REPORTED,
  STATE_ACCEPTED,
  STATE_SUPERSEDED,
  STATE_COMPLETE,
]

export const REQUEST_OPEN = "open" as const
export const REQUEST_ACCEPTED = "accepted" as const
export const REQUEST_SUPERSEDED = "superseded" as const
export const REQUEST_UNCONFIRMED = "unconfirmed" as const

export type RequestState =
  | typeof REQUEST_OPEN
  | typeof REQUEST_ACCEPTED
  | typeof REQUEST_SUPERSEDED
  | typeof REQUEST_UNCONFIRMED

export const REQUEST_STATES: readonly RequestState[] = [
  REQUEST_OPEN,
  REQUEST_ACCEPTED,
  REQUEST_SUPERSEDED,
  REQUEST_UNCONFIRMED,
]

/** States in which a message is finished: all its requests are concluded. */
export const CLOSED_STATES: ReadonlySet<MessageState> = new Set([
  STATE_ACCEPTED,
  STATE_SUPERSEDED,
  STATE_COMPLETE,
])

/** States in which the write gate holds mutating tool calls back. */
export const GATED_STATES: ReadonlySet<MessageState> = new Set([
  STATE_READING,
  STATE_BLOCKED,
  STATE_QUESTION,
  STATE_UNVALIDATED,
])

export const STATE_PROGRESS: Record<MessageState, number> = {
  [STATE_READING]: 0,
  [STATE_WORKING]: 1,
  [STATE_BLOCKED]: 2,
  [STATE_QUESTION]: 3,
  [STATE_VALIDATED]: 4,
  [STATE_UNVALIDATED]: 5,
  [STATE_REPORTED]: 6,
  [STATE_ACCEPTED]: 7,
  [STATE_SUPERSEDED]: 7,
  [STATE_COMPLETE]: 8,
}
