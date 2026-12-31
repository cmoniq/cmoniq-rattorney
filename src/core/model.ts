import {
  CLOSED_STATES, MessageState, REQUEST_ACCEPTED, REQUEST_OPEN, REQUEST_SUPERSEDED,
  REQUEST_UNCONFIRMED, RequestState, STATE_ACCEPTED, STATE_BLOCKED, STATE_COMPLETE,
  STATE_QUESTION, STATE_READING, STATE_REPORTED, STATE_SUPERSEDED, STATE_UNVALIDATED,
  STATE_VALIDATED, STATE_WORKING,
} from "./states.js"
import type { NoReplyDefault, PassiveDecisionTrigger } from "./no-reply-default.js"
import type { OpenHoldSummary, RequestHold, RequestHoldSource, RequestHoldState } from "./request-hold-model.js"

export type { OpenHoldSummary, RequestHold, RequestHoldSource, RequestHoldState }

/** Internal schema version of stored message records (D12: internal, version-checked). */
export const RECORD_SCHEMA_VERSION = 2

export interface MoodEntry {
  target: string
  sentiment: string
}

/**
 * References to the requirements a piece of work serves.
 *
 * The ids are the ones Reqcoon keeps - `PRQ` (product requirement question), `UC` (use case)
 * and `SRQ` (system requirement) - each scoped by the project it belongs to.
 */
export interface RequirementRefs {
  /** Reqcoon project id (e.g. "reqcoon", "rattorney", "board"). */
  project: string
  prqs?: string[]
  ucs?: string[]
  srqs?: string[]
}

/** One requirement lookup of a turn, with match count and optional target project scope. */
export interface RequirementQuery {
  /** The query or show label the agent asked reqcoon for. */
  query: string
  /** The number of matches the lookup found. */
  matches: number
  /** Target project id(s) scoped by the lookup; omitted when workspace-wide. */
  projects?: string[]
}

/**
 * One governing requirement with the text hash its wording had when the context was taken.
 *
 * The hash is what tells a fresh context from a stale one: a requirement whose wording
 * changed since the context was taken no longer says what the agent read (SRQ-RIZ-075).
 */
export interface GoverningRequirement {
  /** The plain id of the requirement, e.g. "SRQ-RAT-187". */
  id: string
  /** The text hash of the wording, as reqcoon answers it; absent when reqcoon did not answer. */
  textHash?: string
}

/** Where a requirement context comes from. */
export type RequirementContextSource = "search" | "task" | "continued"

/**
 * The requirement context of a request or of a task (SRQ-RAT-187).
 *
 * The context says which requirements govern the work and how fresh that answer is: the
 * queries with their match counts, the governing ids with the text hash each requirement
 * had, the ontology concepts and the source the context came from.
 */
export interface RequirementContext {
  /** The requirement searches of the turn, with their match counts. */
  queries?: RequirementQuery[]
  /** The requirements that govern the work, with the text hash each had. */
  governing?: GoverningRequirement[]
  /** The ids of the ontology concepts of the context. */
  concepts?: string[]
  /** Where the context comes from: the searches of the turn, the task or the continued request. */
  source: RequirementContextSource
}

export interface MessageReading {
  facts?: string
  "self-disclosure"?: string
  mood?: MoodEntry[]
  /** One-line note when a message raises no task (confirmation, read-only question, chat). */
  chat?: string
}

export interface Ambiguity {
  text: string
  verdict: "blocking" | "unimportant"
  blockedPaths?: string[]
}

/**
 * The fields the request-contract engine filled in on its own.
 *
 * Every inherited field carries its flag: a request that names its task itself and a request
 * that happens to inherit the claimed task of its session must be distinguishable in the
 * archive - a silent default is a guess the agent never made.
 */
export interface InheritedFields {
  /** The task id came from the claim of the session, not from the agent. */
  taskId?: boolean
  /** The requirements came from the linked task, not from the agent. */
  requirements?: boolean
}

export interface RequestReading {
  /** Short, explicit headline (<= 65 chars) displayed in the OpenCode TUI strip. */
  readonly title?: string
  "requested-action"?: string
  "expected-result"?: string
  "higher-goal"?: string
  ambiguity?: Ambiguity
  /** Preserves unjudged legacy ambiguities imported from pre-2026-11-25 records. */
  "unjudged-ambiguity"?: string
  /** The requirements that govern this request - only the ones that really apply. */
  requirements?: RequirementRefs[]
  /** The requirement context of this request - the searches, the governing ids and the concepts. */
  requirementContext?: RequirementContext
  /** The task this request belongs to (named by the agent or inherited - see `inherited`). */
  taskId?: string
  /** The incident this request belongs to. */
  incidentId?: string
  /** Which fields the engine filled in on its own. */
  inherited?: InheritedFields
}

export type ValidationVerdict = "completed" | "judgement-needed"
/** Legacy verdicts kept readable for historical CouchDB records. */
export type LegacyValidationVerdict = "holds" | "does not hold"
export type AnyValidationVerdict = ValidationVerdict | LegacyValidationVerdict

/** Normalize canonical or legacy verdict strings into the canonical vocabulary. */
export function normalizeValidationVerdict(raw: unknown): ValidationVerdict | undefined {
  if (typeof raw !== "string") return undefined
  const v = raw.trim().toLowerCase()
  if (v === "completed" || v === "holds") return "completed"
  if (v === "judgement-needed" || v === "judgement needed" || v === "does not hold") return "judgement-needed"
  return undefined
}

/** Human-readable label for a validation verdict (used in user-facing output). */
export function formatValidationVerdict(verdict: AnyValidationVerdict): "completed" | "judgement needed" {
  return normalizeValidationVerdict(verdict) === "completed" ? "completed" : "judgement needed"
}

export interface Validation {
  verdict: AnyValidationVerdict
  "expected-result"?: string
  /** Observed proof of the verdict (command output, test result, file check) or "unverified". */
  evidence?: string
  /** Optional git tree hash snapshotted at validation time for tamper-evident auto-approval on accept. */
  validatedTree?: string
  /** Repo-relative paths covered by `validatedTree`. */
  validatedPaths?: string[]
}

export interface Decision {
  request?: string
  kind: "accepted" | "superseded"
  at: string
  reason?: string
  commit?: string
  /** Automatic passive trigger when concluded by a `no-reply default` (`SRQ-RAT-217`) or unvalidated session end (`SRQ-RAT-228`). */
  trigger?: PassiveDecisionTrigger
  /** ISO-8601 timestamp when a passive expiry notice was surfaced on the next prompt. */
  noticedAt?: string
}

/**
 * One clarifying question that was asked on a request.
 *
 * The questions stay on the request in the order they were asked: a question that was
 * answered is not deleted, it is resolved. The order is the history of the round (D25).
 */
export interface AskedQuestion {
  /** The text of the question, as the agent asked it. */
  question: string
  /** When the question was asked (empty for the questions of the older records). */
  askedAt: string
  /** When the agent recorded the resolution of the question (empty while it is open). */
  resolvedAt?: string
  /** How the agent recorded the resolution of the question. */
  resolution?: QuestionResolution
  /** Optional repo-relative paths/prefixes blocked while this question awaits an answer (`SRQ-RAT-002`, `SRQ-RAT-052`). */
  blockedPaths?: string[]
}

/** The ways in which the agent can record the resolution of a blocking question (D25). */
export type QuestionResolution = "answered" | "continued" | "dropped"

/** The ids of the landmarks that a request carries into the context of the agent. */
export interface RequestLandmarks {
  /** The id of the landmark of the kind `rattorney.request` of this request. */
  readonly request?: string
  /** The id of the landmark of the kind `rattorney.request` of the request this one continues. */
  readonly continues?: string
}

export interface RequestEntry {
  id: string
  continues?: string
  /** The landmark ids of the request, so that a later landmark can refer to them. */
  landmarks?: RequestLandmarks
  reading?: RequestReading
  validation?: Validation
  /** Blocking clarification question(s) awaiting user answer (string kept for legacy records). */
  awaiting?: string | string[]
  /** Active repo-relative paths/prefixes blocked while awaiting questions remain open (`SRQ-RAT-002`, `SRQ-RAT-052`). */
  blockedPaths?: string[]
  /** The clarifying questions of this request, in the order they were asked. */
  questions?: AskedQuestion[]
  /** Operations held back pending an explicit developer answer (`SRQ-RAT-226`). */
  holds?: RequestHold[]
  /** Opt-in passive dead-man switch concluding this request on session close or idle expiry (`SRQ-RAT-217`). */
  noReplyDefault?: NoReplyDefault
  decision?: Decision
  state: RequestState
}

/** The origin of the prompt of a message (SRQ-RAT-176). */
export type MessageOrigin = "user" | "program" | "unknown"

/** The agentic IDE and the field of its payload that a value of a message came from. */
export interface MessageFieldSource {
  ide: string
  field: string
}

export interface MessageRecord {
  /** Stable document id in the store (`msg:<stamp>:<session>`). */
  id: string
  /** Internal schema version; older clients refuse newer store schemas. */
  schemaVersion: number
  type: "message"
  session: string
  /** Root of the checkout the session works in - the worktree root in a linked worktree. */
  repo?: string
  /** Branch of that checkout; `HEAD` when the checkout is a detached worktree. */
  branch?: string
  /** Common git directory - the key that groups the worktrees of one repository. */
  repoCommon?: string
  received: string
  stamp: string
  state: MessageState
  prompt: string
  /** Position of the prompt in the session, from 1 (schema 2). */
  index?: number
  /** Origin of the prompt; a record of schema 1 has none, and every prompt then counted as `user`. */
  origin?: MessageOrigin
  /** The agentic IDE that handed the prompt over. */
  ide?: string
  /** Every further field of the prompt as ide-adapter handed it over, `ideDetails` included. */
  fields?: Record<string, unknown>
  /** The source of each field, recorded while `promptProvenance` is enabled. */
  sources?: Record<string, MessageFieldSource>
  /** The judgement-needed requests without a decision this message carries as governing message (SRQ-RAT-126). */
  carried?: string[]
  /** Paths written by this session while this record was active (session-level scope attribution). */
  paths?: string[]
  message?: MessageReading
  requests: RequestEntry[]
  response?: string
  interrupted?: { outcome: string; reason: string; at: string }
  updatedAt: string
}

export function isClosedState(state: MessageState): boolean {
  return CLOSED_STATES.has(state)
}

/** Generate a deterministic message stamp safe for IDs (`2026-11-25T14-24-13-228Z`). */
export function makeStamp(when: Date = new Date()): string {
  return when.toISOString().replace(/[:.]/g, "-")
}

export function makeMessageId(stamp: string, session: string): string {
  return `msg:${stamp}:${session}`
}

export function makeRequestId(stamp: string, indexOneBased: number): string {
  return `${stamp}_r${indexOneBased}`
}

/** Derive the ambiguity verdict of one request, including legacy text/flat-verdict fallback. */
export function verdictOfRequest(request: RequestEntry): "blocking" | "unimportant" | undefined {
  const reading = request.reading
  if (!reading) return undefined
  const beside = (reading as unknown as { verdict?: string }).verdict?.trim().toLowerCase()
  if (beside === "blocking" || beside === "unimportant") return beside
  const ambiguity = reading.ambiguity
  if (!ambiguity) return undefined
  const field = ambiguity.verdict?.trim().toLowerCase()
  if (field === "blocking" || field === "unimportant") return field
  const raw = ambiguity as unknown
  if (typeof raw === "string") {
    const match = raw.match(/verdict:?\s*\**\s*(blocking|unimportant)/i)
    if (match) return match[1].toLowerCase() as "blocking" | "unimportant"
  }
  return undefined
}

/** Concluded state when every request of a message has a decision. */
export function concludedState(requests: RequestEntry[]): MessageState | undefined {
  if (requests.length === 0) return undefined
  if (!requests.every((r) => r.decision !== undefined)) return undefined
  const kinds = new Set(requests.map((r) => r.decision?.kind ?? REQUEST_ACCEPTED))
  if (kinds.size === 1 && kinds.has(REQUEST_ACCEPTED)) return STATE_ACCEPTED
  if (kinds.size === 1 && kinds.has(REQUEST_SUPERSEDED)) return STATE_SUPERSEDED
  return STATE_COMPLETE
}

/** Normalize awaiting clarification question(s) on a request to a clean list of strings. */
export function questionsOfRequest(request: RequestEntry): string[] {
  const raw = request.awaiting
  if (!raw) return []
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    return trimmed ? [trimmed] : []
  }
  if (Array.isArray(raw)) {
    return raw.map((q) => (typeof q === "string" ? q.trim() : "")).filter(Boolean)
  }
  return []
}

export function hasAwaitingQuestions(request: RequestEntry): boolean {
  return questionsOfRequest(request).length > 0
}

/** Derived phase of an individual request within its message. */
export function phaseOfRequest(request: RequestEntry, record: Pick<MessageRecord, "response">): MessageState {
  if (!request.reading) return STATE_READING
  if (!hasAwaitingQuestions(request) && verdictOfRequest(request) === "blocking") return STATE_BLOCKED
  if (hasAwaitingQuestions(request)) return STATE_QUESTION
  if (request.validation) return STATE_VALIDATED
  if (record.response) return STATE_UNVALIDATED
  return STATE_WORKING
}

/** Derive the message state purely from the evidence present on the record. */
export function evidenceState(record: Pick<MessageRecord, "message" | "requests" | "response">): MessageState {
  const requests = record.requests ?? []
  const concluded = concludedState(requests)
  if (concluded) return concluded

  const read =
    requests.length === 0
      ? Boolean(record.message?.chat && record.message.chat.trim().length > 0)
      : requests.every((request) => request.reading !== undefined)
  if (!read) return STATE_READING

  if (requests.some((request) => !hasAwaitingQuestions(request) && verdictOfRequest(request) === "blocking")) {
    return STATE_BLOCKED
  }

  if (requests.some((request) => hasAwaitingQuestions(request))) return STATE_QUESTION

  if (!record.response) {
    if (requests.length === 0 || requests.some((request) => !request.validation)) return STATE_WORKING
    return STATE_VALIDATED
  }

  if (requests.some((request) => !request.validation)) return STATE_UNVALIDATED

  return STATE_REPORTED
}

/**
 * Whether a record was recorded as chat-only: a chat note and no request (D12).
 *
 * Such a message raises no work - nothing may be changed on it until the agent records a
 * request for it.
 */
export function isChatOnlyRecord(record: Pick<MessageRecord, "message" | "requests">): boolean {
  return Boolean(record.message?.chat?.trim()) && record.requests.length === 0
}

/**
 * Whether the validation of the request asks for the judgement of the developer (D13).
 *
 * Such a request is done as far as the work goes, but it waits for a decision: it stays on
 * the list of open requests until the developer decides or the agent reads a later message.
 */
export function isJudgementNeeded(request: RequestEntry): boolean {
  if (!request.validation) return false
  return normalizeValidationVerdict(request.validation.verdict) === "judgement-needed"
}

/**
 * Whether an individual request is still open.
 *
 * A request without a decision is in flight. A validation that asks for the judgement of
 * the developer does not finish it (D13) - the decision of the developer or the reading of a later message
 * in the same session does.
 */
export function isRequestInProgress(request: RequestEntry): boolean {
  if (request.decision) return false
  if (request.validation && !isJudgementNeeded(request)) return false
  return request.state === REQUEST_OPEN || request.state === REQUEST_UNCONFIRMED
}
