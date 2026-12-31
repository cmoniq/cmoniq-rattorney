import { parseBlockedPaths } from "./blocked-paths.js"
import {
  ALLOWED_READING_REQUEST_KEYS,
  ALLOWED_READING_TOP_KEYS,
  BLOCKED_PATHS_RULE,
  CROSS_EAR_DUPLICATION_RULE,
  EXPECTED_RESULT_RULE,
  PROGRAM_ORIGIN_MOOD_RULE,
  PROGRAM_ORIGIN_SELF_DISCLOSURE_RULE,
  READING_REQUEST_KEYS_RULE,
  READING_TOP_KEYS_RULE,
  REQUESTED_ACTION_RULE,
  checkMoodEntryValues,
  checkSelfDisclosureValue,
  checkTitle,
  normalizeEarComparisonText,
  trimAround,
  violationOf,
  type InputRule,
  type InputViolation,
} from "./input-patterns.js"
import type { MessageOrigin } from "./model.js"
import type { RequirementProjects } from "./requirement-projects.js"
import { normalizeRequirementRefs } from "./requirement-refs.js"
import { checkReadingLiftHoldsInput, checkRequestHoldsInput } from "./request-holds.js"
import type { ReadingRequestInput, RecordReadingInput } from "./engine-inputs.js"

const TOP_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_READING_TOP_KEYS)
const REQUEST_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_READING_REQUEST_KEYS)
const STRING_TOP_FIELDS = ["facts", "self-disclosure", "chat"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Hint when an unknown key is a quote-wrapped or snake_case spelling of a recognized key.
 *
 * Some tool transports wrap hyphenated keys in literal quotes (e.g. `"\"expected-result\""`)
 * and models sometimes invent snake_case variants (`expected_result`). Naming the likely
 * intended key lets the caller repair the payload in one turn.
 */
function unknownKeyDetail(key: string, allowed: readonly string[]): string | undefined {
  const hints: string[] = []
  const stripped = key.replace(/^"+|"+$/g, "")
  if (stripped !== key) {
    hints.push("key appears wrapped in literal quotes; pass the unquoted key name")
  }
  const normalized = stripped.replace(/_/g, "-").toLowerCase()
  const match = allowed.find((candidate) => candidate.toLowerCase() === normalized)
  if (match) {
    hints.push(`did you mean "${match}"?`)
  }
  return hints.length > 0 ? hints.join("; ") : undefined
}

/** Check that a required string field on `requests[index]` is present and non-empty. */
function checkRequiredStringField(
  raw: unknown,
  rule: InputRule,
  index: number,
): InputViolation | undefined {
  const field = rule.field.replace("requests[]", `requests[${index}]`)
  if (typeof raw !== "string") {
    const shown = raw === undefined ? "(missing)" : JSON.stringify(raw)
    return { ...violationOf(rule, shown), field }
  }
  if (trimAround(raw).length === 0) {
    return { ...violationOf(rule, raw, "the value is empty"), field }
  }
  return undefined
}

/**
 * The check of the values of one request.
 *
 * The rules live in `input-patterns.ts` and the shape of a requirement reference in
 * `requirement-refs.ts`, so that the schemas of the tools and this check refuse the same
 * values. Every broken value of a request is named, not only the first one: an agent that
 * fixes one value at a time pays a turn for every value.
 */
export function checkRequestInputs(
  request: ReadingRequestInput,
  index: number,
  projects?: RequirementProjects,
): InputViolation[] {
  const violations: InputViolation[] = []
  if (!isPlainObject(request)) {
    violations.push({
      ...violationOf(
        READING_REQUEST_KEYS_RULE,
        JSON.stringify(request),
        "each requests[] entry must be a JSON object",
      ),
      field: `requests[${index}]`,
    })
    return violations
  }

  for (const key of Object.keys(request)) {
    if (request[key] === undefined) continue
    if (!REQUEST_KEY_SET.has(key)) {
      violations.push({
        ...violationOf(
          READING_REQUEST_KEYS_RULE,
          key,
          unknownKeyDetail(key, ALLOWED_READING_REQUEST_KEYS),
        ),
        field: `requests[${index}]`,
      })
    }
  }

  const actionViolation = checkRequiredStringField(request["requested-action"], REQUESTED_ACTION_RULE, index)
  if (actionViolation) violations.push(actionViolation)

  const resultViolation = checkRequiredStringField(request["expected-result"], EXPECTED_RESULT_RULE, index)
  if (resultViolation) violations.push(resultViolation)

  if (typeof request.title === "string") {
    const title = checkTitle(request.title)
    if (title) violations.push({ ...title, field: `requests[${index}].title` })
  }
  if (request.requirements !== undefined) {
    const refs = normalizeRequirementRefs(request.requirements, projects)
    if (!refs.ok) {
      violations.push(...refs.violations.map((violation) => ({
        ...violation,
        field: violation.field.replace("requests[]", `requests[${index}]`),
      })))
    }
  }
  if (request.holds !== undefined) {
    violations.push(...checkRequestHoldsInput(request.holds, index))
  }
  if (isPlainObject(request.ambiguity) && request.ambiguity.blockedPaths !== undefined) {
    const verdict =
      typeof request.ambiguity.verdict === "string"
        ? request.ambiguity.verdict.trim().toLowerCase()
        : ""
    const field = `requests[${index}].ambiguity.blockedPaths`
    if (verdict && verdict !== "blocking") {
      violations.push({
        ...violationOf(
          BLOCKED_PATHS_RULE,
          JSON.stringify(request.ambiguity.blockedPaths),
          'blockedPaths is only allowed when ambiguity.verdict is "blocking"',
        ),
        field,
      })
    } else {
      const parsed = parseBlockedPaths(request.ambiguity.blockedPaths, field)
      if (!parsed.ok) violations.push(...parsed.violations)
    }
  }
  return violations
}

function hasFilledSelfDisclosure(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value === "string") return trimAround(value).length > 0
  return true
}

function hasFilledMood(value: unknown): boolean {
  if (value === undefined) return false
  if (Array.isArray(value)) return value.length > 0
  return true
}

/**
 * The check of the values of a whole reading.
 *
 * The reading is refused as a whole: every broken value of the call is named at once, so
 * that an agent fixes the call in one turn instead of one value per turn.
 */
export function checkReadingInputs(
  input: RecordReadingInput,
  projects?: RequirementProjects,
  origin?: MessageOrigin,
): InputViolation[] {
  const violations: InputViolation[] = []
  const raw = input as unknown as Record<string, unknown>

  for (const key of Object.keys(raw)) {
    if (raw[key] === undefined) continue
    if (!TOP_KEY_SET.has(key)) {
      violations.push(
        violationOf(READING_TOP_KEYS_RULE, key, unknownKeyDetail(key, ALLOWED_READING_TOP_KEYS)),
      )
    }
  }

  const programDisallowedSelfDisclosure =
    origin === "program" && hasFilledSelfDisclosure(raw["self-disclosure"])
  if (programDisallowedSelfDisclosure) {
    const shown =
      typeof raw["self-disclosure"] === "string"
        ? trimAround(raw["self-disclosure"])
        : JSON.stringify(raw["self-disclosure"])
    violations.push(violationOf(PROGRAM_ORIGIN_SELF_DISCLOSURE_RULE, shown))
  }
  if (origin === "program" && hasFilledMood(raw.mood)) {
    violations.push(violationOf(PROGRAM_ORIGIN_MOOD_RULE, JSON.stringify(raw.mood)))
  }

  for (const field of STRING_TOP_FIELDS) {
    if (field === "self-disclosure" && programDisallowedSelfDisclosure) continue
    const value = raw[field]
    if (value !== undefined && typeof value !== "string") {
      violations.push({
        field,
        value: JSON.stringify(value),
        rule: "must be one string of prose, not a list or object",
        example: field === "chat" ? "no task - read-only" : "The login endpoint times out after 5s on cold start.",
      })
    }
  }

  if (origin !== "program") {
    if (typeof raw["self-disclosure"] === "string") {
      const filler = checkSelfDisclosureValue(raw["self-disclosure"])
      if (filler) violations.push(filler)
    }
    if (raw.mood !== undefined) {
      violations.push(...checkMoodEntryValues(raw.mood))
    }
  }

  if (raw.requests !== undefined && !Array.isArray(raw.requests)) {
    violations.push({
      field: "requests",
      value: JSON.stringify(raw.requests),
      rule: "must be an array of request objects",
      example: `[${READING_REQUEST_KEYS_RULE.example}]`,
    })
  }

  if (raw.decisions !== undefined && !Array.isArray(raw.decisions)) {
    violations.push({
      field: "decisions",
      value: JSON.stringify(raw.decisions),
      rule: "must be an array of decision objects",
      example: '[{"request": "<request-id>", "kind": "accepted"}]',
    })
  }

  if (raw.liftHolds !== undefined) {
    violations.push(...checkReadingLiftHoldsInput(raw.liftHolds, origin))
  }

  if (Array.isArray(input.requests)) {
    for (const [index, request] of input.requests.entries()) {
      violations.push(...checkRequestInputs(request, index, projects))
    }
  }

  violations.push(...checkCrossEarDuplication(input))
  return violations
}

/** Reject exact normalized duplication copied across distinct four-ears fields. */
function checkCrossEarDuplication(input: RecordReadingInput): InputViolation[] {
  const violations: InputViolation[] = []
  const facts = typeof input.facts === "string" ? normalizeEarComparisonText(input.facts) : ""
  const sd = typeof input["self-disclosure"] === "string" ? normalizeEarComparisonText(input["self-disclosure"]) : ""

  if (facts && sd && facts === sd) {
    violations.push({
      ...violationOf(CROSS_EAR_DUPLICATION_RULE, trimAround(input["self-disclosure"]!), "self-disclosure duplicates facts"),
      field: "self-disclosure",
    })
  }

  const reqs = Array.isArray(input.requests) ? input.requests : []
  for (const [index, req] of reqs.entries()) {
    if (!isPlainObject(req)) continue
    const action = typeof req["requested-action"] === "string" ? normalizeEarComparisonText(req["requested-action"]) : ""
    const expected = typeof req["expected-result"] === "string" ? normalizeEarComparisonText(req["expected-result"]) : ""
    const goal = typeof req["higher-goal"] === "string" ? normalizeEarComparisonText(req["higher-goal"]) : ""

    if (action && expected && action === expected) {
      violations.push({
        ...violationOf(
          CROSS_EAR_DUPLICATION_RULE,
          trimAround(req["expected-result"] as string),
          `requests[${index}].expected-result duplicates requested-action`,
        ),
        field: `requests[${index}].expected-result`,
      })
    }
    if (goal && action && goal === action) {
      violations.push({
        ...violationOf(
          CROSS_EAR_DUPLICATION_RULE,
          trimAround(req["higher-goal"] as string),
          `requests[${index}].higher-goal duplicates requested-action`,
        ),
        field: `requests[${index}].higher-goal`,
      })
    } else if (goal && expected && goal === expected) {
      violations.push({
        ...violationOf(
          CROSS_EAR_DUPLICATION_RULE,
          trimAround(req["higher-goal"] as string),
          `requests[${index}].higher-goal duplicates expected-result`,
        ),
        field: `requests[${index}].higher-goal`,
      })
    }
  }

  if (reqs.length === 1 && isPlainObject(reqs[0])) {
    const onlyAction =
      typeof reqs[0]["requested-action"] === "string" ? normalizeEarComparisonText(reqs[0]["requested-action"]) : ""
    if (facts && onlyAction && facts === onlyAction) {
      violations.push({
        ...violationOf(
          CROSS_EAR_DUPLICATION_RULE,
          trimAround(input.facts!),
          "facts duplicates requests[0].requested-action (omit facts when the prompt adds no factual state beyond the request)",
        ),
        field: "facts",
      })
    }
    if (sd && onlyAction && sd === onlyAction) {
      violations.push({
        ...violationOf(
          CROSS_EAR_DUPLICATION_RULE,
          trimAround(input["self-disclosure"]!),
          "self-disclosure duplicates requests[0].requested-action",
        ),
        field: "self-disclosure",
      })
    }
  }
  return violations
}
