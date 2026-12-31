import type { InputRule } from "./input-patterns.js"

/** Lifecycle state of a request hold (`SRQ-RAT-226`). */
export type RequestHoldState = "open" | "lifted"

/** Verified provenance of the developer answer that lifted a request hold (`SRQ-RAT-226`). */
export type RequestHoldSource =
  | {
      readonly kind: "message"
      readonly messageId: string
      readonly session: string
      readonly origin: "user" | "unknown"
    }
  | {
      readonly kind: "decision"
      readonly approvalId: string
      readonly taskId: string
    }

/** One operation held back pending an explicit developer answer (`SRQ-RAT-226`). */
export interface RequestHold {
  /** Named operation in plain words, e.g. "run the migration" (1..240 trimmed chars, no NUL). */
  readonly operation: string
  /** Lifecycle state: starts "open", transitions monotonically to "lifted". */
  readonly state: RequestHoldState
  /** ISO-8601 UTC timestamp set by rattorney when the hold was recorded. */
  readonly createdAt: string
  /** Lifting answer recorded when state === "lifted" (1..240 trimmed chars, no NUL). */
  readonly answer?: string
  /** Verified provenance source of the lifting answer (present iff state === "lifted"). */
  readonly source?: RequestHoldSource
  /** ISO-8601 UTC timestamp set by rattorney when state === "lifted". */
  readonly liftedAt?: string
}

/** Derived projection of an open request hold (never persisted on `Task`). */
export interface OpenHoldSummary {
  readonly requestId: string
  readonly title?: string
  readonly operation: string
  readonly createdAt: string
}

/** Summary of one hold transitioned to `lifted` during a reading or lift call. */
export interface LiftedHoldSummary {
  readonly requestId: string
  readonly title?: string
  readonly operation: string
  readonly answer: string
  readonly source: RequestHoldSource
  readonly liftedAt: string
}

/** Listed request hold row returned by `rattorney request hold list` (`SRQ-RAT-226`). */
export interface ListedRequestHold {
  readonly requestId: string
  readonly title?: string
  readonly session: string
  readonly taskId?: string
  readonly operation: string
  readonly state: RequestHoldState
  readonly createdAt: string
  readonly answer?: string
  readonly source?: RequestHoldSource
  readonly liftedAt?: string
}

/** Pre-validated hold lift ready to apply atomically after all checks pass. */
export interface PlannedHoldLift {
  readonly recordId: string
  readonly requestId: string
  readonly normalizedOperation: string
  readonly answer: string
  readonly source: RequestHoldSource
}

export const HOLD_OPERATION_MAX_LENGTH = 240
export const HOLD_ANSWER_MAX_LENGTH = 240
export const ALLOWED_LIFT_HOLD_KEYS = ["request", "operation", "answer"] as const
export const ALLOWED_ADD_HOLD_KEYS = ["session", "request", "operation"] as const
export const ALLOWED_STANDALONE_LIFT_HOLD_KEYS = [
  "session", "request", "operation", "answer", "messageId", "approvalId", "taskId",
] as const

/** Normalize a request hold operation for matching and duplicate detection (`SRQ-RAT-226`). */
export function normalizeHoldOperation(value: string): string {
  return value.replace(/^\s+|\s+$/g, "").replace(/\s+/g, " ").toLowerCase()
}

export const REQUEST_HOLDS_RULE: InputRule = {
  field: "requests[].holds[]",
  maxLength: HOLD_OPERATION_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${HOLD_OPERATION_MAX_LENGTH} characters without NUL bytes, with no duplicate open operation on the same request after trimming, whitespace collapsing, and lowercasing`,
  example: "run the migration",
}

export const LIFT_HOLDS_KEYS_RULE: InputRule = {
  field: "liftHolds[]",
  rule: `object with only recognized keys: ${ALLOWED_LIFT_HOLD_KEYS.join(", ")}`,
  example: '{"request":"2026-12-30T18-00-00-000Z_r1","operation":"run the migration","answer":"Migration SQL looks good, run it now."}',
}

export const LIFT_HOLD_REQUEST_RULE: InputRule = {
  field: "liftHolds[].request",
  rule: "required non-empty string naming an existing request id",
  example: "2026-12-30T18-00-00-000Z_r1",
}

export const LIFT_HOLD_OPERATION_RULE: InputRule = {
  field: "liftHolds[].operation",
  maxLength: HOLD_OPERATION_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${HOLD_OPERATION_MAX_LENGTH} characters without NUL bytes matching an open request hold on the target request`,
  example: "run the migration",
}

export const LIFT_HOLD_ANSWER_RULE: InputRule = {
  field: "liftHolds[].answer",
  maxLength: HOLD_ANSWER_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${HOLD_ANSWER_MAX_LENGTH} characters without NUL bytes recording the developer's lifting answer`,
  example: "Migration SQL looks good, run it now.",
}

export const PROGRAM_ORIGIN_LIFT_HOLD_RULE: InputRule = {
  field: "liftHolds",
  rule: 'refused when the governing message has origin "program"; lift holds only from a non-program message or a recorded task decision approval',
  example: '{"facts": "Scheduled runner checked migration status.", "requests": [{"title": "...", "requested-action": "...", "expected-result": "..."}]}',
}

export const ADD_HOLD_KEYS_RULE: InputRule = {
  field: "add_request_hold",
  rule: `only recognized keys are allowed: ${ALLOWED_ADD_HOLD_KEYS.join(", ")}`,
  example: '{"request":"2026-12-30T18-00-00-000Z_r1","operation":"run the migration"}',
}

export const LIFT_HOLD_KEYS_RULE: InputRule = {
  field: "lift_request_hold",
  rule: `only recognized keys are allowed: ${ALLOWED_STANDALONE_LIFT_HOLD_KEYS.join(", ")}`,
  example: '{"request":"2026-12-30T18-00-00-000Z_r1","operation":"run the migration","answer":"Go ahead and run the migration."}',
}

export const HOLD_OPERATION_RULE: InputRule = {
  field: "operation",
  maxLength: HOLD_OPERATION_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${HOLD_OPERATION_MAX_LENGTH} characters without NUL bytes`,
  example: "run the migration",
}

export const HOLD_ANSWER_RULE: InputRule = {
  field: "answer",
  maxLength: HOLD_ANSWER_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${HOLD_ANSWER_MAX_LENGTH} characters without NUL bytes`,
  example: "Go ahead and run the migration.",
}

export const HOLD_PROVENANCE_RULE: InputRule = {
  field: "messageId",
  rule: 'messageId and approvalId are mutually exclusive; messageId must name a stored message whose origin is not "program", approvalId must match a recorded decision note on a linked task, and omitting both requires a non-"program" governing message on the session',
  example: '{"request":"2026-12-30T18-00-00-000Z_r1","operation":"run the migration","answer":"Go ahead and run the migration."}',
}

export const HOLD_INPUT_RULES: readonly InputRule[] = [
  REQUEST_HOLDS_RULE,
  LIFT_HOLDS_KEYS_RULE,
  LIFT_HOLD_REQUEST_RULE,
  LIFT_HOLD_OPERATION_RULE,
  LIFT_HOLD_ANSWER_RULE,
  PROGRAM_ORIGIN_LIFT_HOLD_RULE,
  ADD_HOLD_KEYS_RULE,
  LIFT_HOLD_KEYS_RULE,
  HOLD_OPERATION_RULE,
  HOLD_ANSWER_RULE,
  HOLD_PROVENANCE_RULE,
]
