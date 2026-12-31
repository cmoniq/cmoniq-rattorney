/**
 * The rules of the input specification, defined once.
 *
 * The specification (`.specify/input.md`) states three rules. The schemas of the tools and
 * the services that read the values use these definitions, so that the schema refuses
 * exactly what the service refuses - a rule that is written twice drifts apart, and the
 * agent pays a turn for the difference.
 */

import { HOLD_INPUT_RULES } from "./request-hold-model.js"
import { TASK_FOCUS_INPUT_RULES } from "./task-focus-input-rules.js"
export {
  ADD_HOLD_KEYS_RULE, ALLOWED_ADD_HOLD_KEYS, ALLOWED_LIFT_HOLD_KEYS, ALLOWED_STANDALONE_LIFT_HOLD_KEYS,
  HOLD_ANSWER_MAX_LENGTH, HOLD_ANSWER_RULE, HOLD_INPUT_RULES, HOLD_OPERATION_MAX_LENGTH, HOLD_OPERATION_RULE,
  HOLD_PROVENANCE_RULE, LIFT_HOLD_ANSWER_RULE, LIFT_HOLD_KEYS_RULE, LIFT_HOLD_OPERATION_RULE, LIFT_HOLD_REQUEST_RULE,
  LIFT_HOLDS_KEYS_RULE, PROGRAM_ORIGIN_LIFT_HOLD_RULE, REQUEST_HOLDS_RULE, normalizeHoldOperation,
} from "./request-hold-model.js"
export {
  ALLOWED_FOCUS_STEP_ACTION_KEYS, ALLOWED_STEP_CAPABILITY_REF_KEYS, ALLOWED_TASK_FOCUS_STEP_KEYS,
  FOCUS_STEP_ACTION_KEYS_RULE, FOCUS_STEP_EVIDENCE_RULE, FOCUS_STEP_LABEL_MAX_LENGTH,
  FOCUS_STEP_PROFILE_MAX_LENGTH, FOCUS_STEP_REASON_RULE, FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH,
  TASK_FOCUS_ABILITY_RULE, TASK_FOCUS_CAPABILITY_KEYS_RULE, TASK_FOCUS_CONFLICT_RULE,
  TASK_FOCUS_INPUT_RULES, TASK_FOCUS_LABEL_RULE, TASK_FOCUS_PROFILE_RULE,
  TASK_FOCUS_REQUIRED_EVIDENCE_RULE, TASK_FOCUS_SEQUENCE_RULE, TASK_FOCUS_STEP_KEYS_RULE,
} from "./task-focus-input-rules.js"

/** One rule of the input specification. */
export interface InputRule {
  /** The field the rule governs. */
  readonly field: string
  /** The rule in the words of the specification. */
  readonly rule: string
  /** The example of the specification - the shape a valid value has. */
  readonly example: string
  /** The regular expression a value must match; absent for a rule of length. */
  readonly source?: string
  /** The longest value the rule allows; absent for a rule of a shape. */
  readonly maxLength?: number
}

/** The rule of a requirement id. */
export const REQUIREMENT_ID_RULE: InputRule = {
  field: "requests[].requirements[]",
  source: "^(PRQ|UC|SRQ)-[A-Z]{2,3}-[0-9]{3}$",
  rule: "matches ^(PRQ|UC|SRQ)-[A-Z]{2,3}-[0-9]{3}$, and its middle part is the prefix of a project that reqcoon registers",
  example: "SRQ-RAT-140",
}

/** The rule of the title of a request. */
export const TITLE_RULE: InputRule = {
  field: "requests[].title",
  maxLength: 65,
  rule: "at most 65 characters",
  example: "Add native JSON elements to Reqcoon",
}

/** The rule of a chain. */
export const CHAIN_RULE: InputRule = {
  field: "chain",
  source: "^[a-z0-9]+([.-][a-z0-9]+)*$",
  rule: "matches ^[a-z0-9]+([.-][a-z0-9]+)*$",
  example: "rattorney-cli",
}

/** Maximum character length of a single normalized Cmoniq item tag. */
export const TAG_MAX_LENGTH = 64
export const HANDOFF_SUMMARY_MAX_LENGTH = 240
export const HANDOFF_HOST_MAX_LENGTH = 64
/** Maximum character length of one repo-relative path or prefix in `blockedPaths`. */
export const BLOCKED_PATH_MAX_LENGTH = 260
export const ALLOWED_HANDOFF_KEYS = ["to", "summary", "host", "after"] as const

export const HANDOFF_KEYS_RULE: InputRule = {
  field: "handoff",
  rule: `only recognized handoff keys are allowed: ${ALLOWED_HANDOFF_KEYS.join(", ")}`,
  example: '{"to":"agent","host":"workstation-b","after":"2026-12-29T22:22:18Z","summary":"Verify 24h check history on build-host and close."}',
}
export const HANDOFF_ACTOR_RULE: InputRule = { field: "handoff.to", rule: 'must be "agent" or "human"', example: "agent" }
export const HANDOFF_SUMMARY_RULE: InputRule = {
  field: "handoff.summary",
  maxLength: HANDOFF_SUMMARY_MAX_LENGTH,
  rule: `non-empty string of at most ${HANDOFF_SUMMARY_MAX_LENGTH} characters (trimmed)`,
  example: "Verify 24h check history on build-host and close.",
}
export const HANDOFF_HOST_RULE: InputRule = {
  field: "handoff.host",
  source: "^\\S+$",
  maxLength: HANDOFF_HOST_MAX_LENGTH,
  rule: `non-empty string of at most ${HANDOFF_HOST_MAX_LENGTH} characters without whitespace (trimmed)`,
  example: "workstation-b",
}
export const HANDOFF_AFTER_RULE: InputRule = {
  field: "handoff.after",
  rule: "valid ISO-8601 calendar date (YYYY-MM-DD, interpreted as 00:00:00.000Z) or timezone-qualified ISO-8601 timestamp (Z or ±HH:MM)",
  example: "2026-12-29T22:22:18Z",
}

/** The single-source rule of an item tag across rattorney (and sibling Cmoniq tools). */
export const TAG_RULE: InputRule = {
  field: "tags[]",
  source: "^[a-z0-9]+([._:/-][a-z0-9]+)*$",
  maxLength: TAG_MAX_LENGTH,
  rule: `at most ${TAG_MAX_LENGTH} characters and matches ^[a-z0-9]+([._:/-][a-z0-9]+)*$ (lowercase alphanumeric segments separated by ., _, :, /, or -)`,
  example: "area:ui",
}

/** Recognized top-level keys of a reading payload (CLI, MCP, and engine). */
export const ALLOWED_READING_TOP_KEYS = [
  "session", "prompt", "facts", "self-disclosure", "mood", "chat", "requests", "decisions", "focus", "liftHolds",
] as const

/** Recognized keys of one item in `requests[]`. */
export const ALLOWED_READING_REQUEST_KEYS = [
  "title", "requested-action", "expected-result", "higher-goal", "continues",
  "taskId", "incidentId", "requirements", "concepts", "ambiguity", "holds",
] as const

/** The rule of unknown top-level keys on a reading call. */
export const READING_TOP_KEYS_RULE: InputRule = {
  field: "reading",
  rule: `only recognized reading keys are allowed: ${ALLOWED_READING_TOP_KEYS.join(", ")}`,
  example: '{"facts": "...", "requests": [{"title": "...", "requested-action": "...", "expected-result": "..."}]}',
}

/** The rule of unknown keys on a `requests[]` item. */
export const READING_REQUEST_KEYS_RULE: InputRule = {
  field: "requests[]",
  rule: `only recognized request keys are allowed: ${ALLOWED_READING_REQUEST_KEYS.join(", ")}`,
  example: '{"title": "Add health endpoint", "requested-action": "Add GET /health", "expected-result": "GET /health returns 200"}',
}

/** The rule of `requests[].requested-action`. */
export const REQUESTED_ACTION_RULE: InputRule = {
  field: "requests[].requested-action",
  rule: "required non-empty string naming the concrete action requested for this deliverable",
  example: "Add GET /health endpoint",
}

/** The rule of `requests[].expected-result`. */
export const EXPECTED_RESULT_RULE: InputRule = {
  field: "requests[].expected-result",
  rule: "required non-empty string naming the verifiable outcome that holds when done",
  example: "GET /health returns 200 OK",
}

/** The rule of `self-disclosure` on program-origin prompts (SRQ-RAT-177, SRQ-RAT-143). */
export const PROGRAM_ORIGIN_SELF_DISCLOSURE_RULE: InputRule = {
  field: "self-disclosure",
  rule: 'refused when the governing message has origin "program"; allowed on origins "user", "unknown", and origin-less messages',
  example: '{"facts": "Taskybara dispatched task t-123.", "requests": [{"title": "...", "requested-action": "...", "expected-result": "..."}]}',
}

/** The rule of `mood` on program-origin prompts (SRQ-RAT-177, SRQ-RAT-143). */
export const PROGRAM_ORIGIN_MOOD_RULE: InputRule = {
  field: "mood",
  rule: 'refused when the governing message has origin "program"; allowed on origins "user", "unknown", and origin-less messages',
  example: '{"facts": "Taskybara dispatched task t-123.", "requests": [{"title": "...", "requested-action": "...", "expected-result": "..."}]}',
}

/** Pure filler values that carry no genuine attitude in `mood[].sentiment`. */
export const MOOD_SENTIMENT_FILLER_RE =
  /^(neutral|none|n\/a|none observed|nothing|matter-of-fact|objective|normal)\.?$/i

/** Desire or action phrases that belong in `requests[]`, never in `mood[].sentiment`. */
export const MOOD_SENTIMENT_DESIRE_RE =
  /^(wants?|needs?|asks?|asking|requests?|requesting|would like|prefers? to|should|must)\b/i

/** Pure filler values that carry no genuine speaker insight in `self-disclosure`. */
export const SELF_DISCLOSURE_FILLER_RE =
  /^(none|n\/a|nothing|nothing revealed|not applicable|no self-disclosure)\.?$/i

/** Desire or task-restatement leads that belong in `requests[]`, never in `self-disclosure`. */
export const SELF_DISCLOSURE_DESIRE_RE =
  /^(?:(?:(?:the\s+)?(?:user|developer)|simon)\s+)?(?:wants?|needs?|asks?|is\s+asking|requests?|is\s+requesting|would\s+like)\b/i

/** Leading speaker-appeal or option-choice wrapper stripped when detecting verbatim cross-ear copy-paste. */
const SPEAKER_APPEAL_PREFIX_RE =
  /^(?:simon|the user|user|the developer|developer)\s+(?:(?:asks?|asked|wants?|wanted|requests?|requested|needs?)\s+(?:(?:me|us)\s+)?(?:(?:to|for)\s+)?|(?:chose|selected|picked|confirmed|approved)\s+(?:option\s+)?[a-z0-9.#-]+\s*(?::|to)\s+)/i

/** The rule of `mood[].target` (SRQ-RAT-143). */
export const MOOD_TARGET_RULE: InputRule = {
  field: "mood[].target",
  rule: "must be a non-empty string naming what or who the sentiment is directed at",
  example: "repeated hook blocks",
}

/** The rule of `mood[].sentiment` (SRQ-RAT-143). */
export const MOOD_SENTIMENT_RULE: InputRule = {
  field: "mood[].sentiment",
  rule: 'must be a non-empty observed attitude/feeling label — never filler ("neutral", "none") and never a desire/action phrase ("wants ...", "needs ...")',
  example: "frustrated but constructive",
}

/** The rule against filler in `self-disclosure` (SRQ-RAT-143). */
export const SELF_DISCLOSURE_FILLER_RULE: InputRule = {
  field: "self-disclosure",
  rule: 'must reveal something concrete about the speaker — omit instead of writing filler ("None.", "N/A", "Nothing revealed")',
  example: "The developer prioritizes strict isolation around parallel live sessions.",
}

/** The rule against task-desire leads in `self-disclosure` (SRQ-RAT-143). */
export const SELF_DISCLOSURE_DESIRE_RULE: InputRule = {
  field: "self-disclosure",
  rule: 'must capture speaker values, priorities, or mental model — never task-desire leads ("User wants ...", "Wants to ...", "Needs ..."); put requested work in requests[] or omit self-disclosure',
  example: "The developer prioritizes strict isolation around parallel live sessions.",
}

/** The rule against copying the same normalized text across distinct four-ears fields (SRQ-RAT-143). */
export const CROSS_EAR_DUPLICATION_RULE: InputRule = {
  field: "reading",
  rule: "each four-ears field must hold distinct information — never copy identical normalized text across facts, self-disclosure, requested-action, expected-result, or higher-goal",
  example:
    '{"facts": "CI fails after the hook change.", "requests": [{"requested-action": "Reorder the hooks", "expected-result": "CI passes with 0 failures"}]}',
}

/** The rule of optional `blockedPaths` scoping on blocking ambiguities and questions (`SRQ-RAT-002`, `SRQ-RAT-052`). */
export const BLOCKED_PATHS_RULE: InputRule = {
  field: "blockedPaths",
  maxLength: BLOCKED_PATH_MAX_LENGTH,
  rule: `optional non-empty array of repo-relative paths or directory prefixes (1 to ${BLOCKED_PATH_MAX_LENGTH} trimmed characters each, without NUL bytes, backslashes, leading /, ~, drive letters, '.' alone, or '..' traversal); allowed only for blocking ambiguities or clarifying questions`,
  example: '["migrations/"]',
}

/** Every rule of the specification, in the order of the table of the specification. */
export const INPUT_RULES: readonly InputRule[] = [
  REQUIREMENT_ID_RULE, TITLE_RULE, CHAIN_RULE, TAG_RULE,
  READING_TOP_KEYS_RULE, READING_REQUEST_KEYS_RULE, REQUESTED_ACTION_RULE, EXPECTED_RESULT_RULE,
  PROGRAM_ORIGIN_SELF_DISCLOSURE_RULE, PROGRAM_ORIGIN_MOOD_RULE, MOOD_TARGET_RULE, MOOD_SENTIMENT_RULE,
  SELF_DISCLOSURE_FILLER_RULE, SELF_DISCLOSURE_DESIRE_RULE, CROSS_EAR_DUPLICATION_RULE,
  HANDOFF_KEYS_RULE, HANDOFF_ACTOR_RULE, HANDOFF_SUMMARY_RULE, HANDOFF_HOST_RULE, HANDOFF_AFTER_RULE,
  ...TASK_FOCUS_INPUT_RULES,
  ...HOLD_INPUT_RULES,
  BLOCKED_PATHS_RULE,
]

/** Every regular expression the rules define - the schemas may use no other one. */
export const INPUT_PATTERN_SOURCES: readonly string[] = INPUT_RULES.flatMap((rule) =>
  rule.source ? [rule.source] : [],
)

/** Every length the rules define - the schemas may use no other one. */
export const INPUT_MAX_LENGTHS: readonly number[] = INPUT_RULES.flatMap((rule) =>
  rule.maxLength === undefined ? [] : [rule.maxLength],
)

/** A value that breaks a rule. */
export interface InputViolation {
  /** The field the value belongs to. */
  readonly field: string
  /** The value as it arrived. */
  readonly value: string
  /** The rule the value breaks. */
  readonly rule: string
  /** The example of the rule - the shape a valid value has. */
  readonly example: string
  /** The part of the rule that the value breaks, when the rule has more than one part. */
  readonly detail?: string
}

/**
 * The spaces around a value - only they are removed before the check.
 *
 * Nothing else is repaired: a value that breaks a rule apart from its spaces breaks it.
 */
export function trimAround(value: string): string {
  return value.replace(/^\s+|\s+$/g, "")
}

/** The violation of a rule by a value. */
export function violationOf(rule: InputRule, value: string, detail?: string): InputViolation {
  return {
    field: rule.field,
    value,
    rule: rule.rule,
    example: rule.example,
    ...(detail ? { detail } : {}),
  }
}

/** The title check of the specification. */
export function checkTitle(value: string): InputViolation | undefined {
  const trimmed = trimAround(value)
  if (trimmed.length <= (TITLE_RULE.maxLength ?? 0)) return undefined
  return violationOf(TITLE_RULE, trimmed, `the value is ${trimmed.length} characters long`)
}

/** The chain check of the specification. */
export function checkChain(value: string): InputViolation | undefined {
  const trimmed = trimAround(value)
  if (new RegExp(CHAIN_RULE.source ?? "").test(trimmed)) return undefined
  return violationOf(CHAIN_RULE, trimmed)
}

/** The tag check of the specification (trim-only; refuses blank, oversized, or non-matching tags). */
export function checkTag(value: string, field: string = TAG_RULE.field): InputViolation | undefined {
  const trimmed = trimAround(value)
  if (trimmed.length === 0) {
    return { ...violationOf(TAG_RULE, value, "the tag is empty"), field }
  }
  if (trimmed.length > TAG_MAX_LENGTH) {
    return {
      ...violationOf(TAG_RULE, trimmed, `the tag is ${trimmed.length} characters long`),
      field,
    }
  }
  if (!new RegExp(TAG_RULE.source ?? "").test(trimmed)) {
    return { ...violationOf(TAG_RULE, trimmed), field }
  }
  return undefined
}

/**
 * The requirement id check of the specification.
 *
 * The prefixes are the prefixes of the projects that reqcoon registers in the workspace; an
 * empty list means that the workspace registers no project, and then no id can name one.
 */
export function checkRequirementId(value: string, prefixes: readonly string[]): InputViolation | undefined {
  const trimmed = trimAround(value)
  if (!new RegExp(REQUIREMENT_ID_RULE.source ?? "").test(trimmed)) {
    return violationOf(REQUIREMENT_ID_RULE, trimmed)
  }
  const prefix = trimmed.split("-")[1] ?? ""
  if (prefixes.includes(prefix)) return undefined
  return violationOf(
    REQUIREMENT_ID_RULE,
    trimmed,
    prefixes.length > 0
      ? `the prefix "${prefix}" is not one of the prefixes reqcoon registers (${prefixes.join(", ")})`
      : `the prefix "${prefix}" belongs to no project - this workspace registers no Reqcoon project`,
  )
}

/** Check `self-disclosure` for empty-meaning filler strings or task-desire leads. */
export function checkSelfDisclosureValue(value: string): InputViolation | undefined {
  const trimmed = trimAround(value)
  if (trimmed.length === 0) return undefined
  if (SELF_DISCLOSURE_FILLER_RE.test(trimmed)) {
    return violationOf(SELF_DISCLOSURE_FILLER_RULE, trimmed, "omit self-disclosure when nothing personal is revealed")
  }
  if (SELF_DISCLOSURE_DESIRE_RE.test(trimmed)) {
    return violationOf(
      SELF_DISCLOSURE_DESIRE_RULE,
      trimmed,
      'describe speaker values or priorities instead of "wants/needs/asks ...", or omit self-disclosure',
    )
  }
  return undefined
}

/** Check `mood[]` entries for missing targets, neutral filler, or desire/action phrases in sentiment. */
export function checkMoodEntryValues(raw: unknown): InputViolation[] {
  if (!Array.isArray(raw)) return []
  const violations: InputViolation[] = []
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    if (typeof obj.target === "string" && trimAround(obj.target).length === 0) {
      violations.push({
        ...violationOf(MOOD_TARGET_RULE, obj.target, "target is empty"),
        field: `mood[${index}].target`,
      })
    }
    if (typeof obj.sentiment === "string") {
      const sentiment = trimAround(obj.sentiment)
      if (sentiment.length === 0) {
        violations.push({
          ...violationOf(MOOD_SENTIMENT_RULE, obj.sentiment, "sentiment is empty"),
          field: `mood[${index}].sentiment`,
        })
      } else if (MOOD_SENTIMENT_FILLER_RE.test(sentiment)) {
        violations.push({
          ...violationOf(MOOD_SENTIMENT_RULE, sentiment, "omit mood when tone is neutral or matter-of-fact"),
          field: `mood[${index}].sentiment`,
        })
      } else if (MOOD_SENTIMENT_DESIRE_RE.test(sentiment)) {
        violations.push({
          ...violationOf(
            MOOD_SENTIMENT_RULE,
            sentiment,
            "desires and requested changes belong in requests[], not mood[].sentiment",
          ),
          field: `mood[${index}].sentiment`,
        })
      }
    }
  }
  return violations
}

/** Normalize ear text for exact-duplication comparison (ignoring case, punctuation, and "User asks to" wrappers). */
export function normalizeEarComparisonText(value: string): string {
  const stripped = trimAround(value).replace(SPEAKER_APPEAL_PREFIX_RE, "")
  return stripped
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

/** One violation as a line of a refusal: the value, its rule and the example of the rule. */
export function describeViolation(violation: InputViolation): string {
  const rule = violation.detail ? `${violation.rule} (${violation.detail})` : violation.rule
  return `${violation.field}: "${violation.value}" - the rule: ${rule} - the example: ${violation.example}`
}

/** Every violation of a call as the lines of a refusal. */
export function describeViolations(violations: readonly InputViolation[]): string {
  return violations.map((violation, index) => `${index + 1}. ${describeViolation(violation)}`).join("\n")
}
