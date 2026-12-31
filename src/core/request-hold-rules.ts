import { trimAround, violationOf, type InputRule, type InputViolation } from "./input-patterns.js"
import type { MessageOrigin } from "./model.js"
import {
  ADD_HOLD_KEYS_RULE,
  ALLOWED_ADD_HOLD_KEYS,
  ALLOWED_LIFT_HOLD_KEYS,
  ALLOWED_STANDALONE_LIFT_HOLD_KEYS,
  HOLD_ANSWER_MAX_LENGTH,
  HOLD_ANSWER_RULE,
  HOLD_OPERATION_MAX_LENGTH,
  HOLD_OPERATION_RULE,
  LIFT_HOLD_ANSWER_RULE,
  LIFT_HOLD_KEYS_RULE,
  LIFT_HOLD_OPERATION_RULE,
  LIFT_HOLD_REQUEST_RULE,
  LIFT_HOLDS_KEYS_RULE,
  PROGRAM_ORIGIN_LIFT_HOLD_RULE,
  REQUEST_HOLDS_RULE,
  normalizeHoldOperation,
  type RequestHold,
} from "./request-hold-model.js"

const LIFT_HOLD_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_LIFT_HOLD_KEYS)
const ADD_HOLD_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_ADD_HOLD_KEYS)
const STANDALONE_LIFT_HOLD_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_STANDALONE_LIFT_HOLD_KEYS)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unknownKeyHint(key: string, allowed: readonly string[]): string | undefined {
  const hints: string[] = []
  const stripped = key.replace(/^"+|"+$/g, "")
  if (stripped !== key) hints.push("key appears wrapped in literal quotes; pass the unquoted key name")
  const normalized = stripped.replace(/_/g, "-").toLowerCase()
  const match = allowed.find((candidate) => candidate.toLowerCase() === normalized)
  if (match) hints.push(`did you mean "${match}"?`)
  return hints.length > 0 ? hints.join("; ") : undefined
}

function validateHoldText(
  raw: unknown,
  maxLength: number,
  rule: InputRule,
  field: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly violation: InputViolation } {
  if (typeof raw !== "string") {
    const shown = raw === undefined ? "(missing)" : JSON.stringify(raw)
    return { ok: false, violation: { ...violationOf(rule, shown, "must be a non-empty string"), field } }
  }
  if (raw.includes("\0")) {
    return { ok: false, violation: { ...violationOf(rule, raw, "must not contain NUL bytes"), field } }
  }
  const trimmed = trimAround(raw)
  if (trimmed.length === 0) {
    return { ok: false, violation: { ...violationOf(rule, raw, "the value is empty"), field } }
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      violation: { ...violationOf(rule, trimmed, `the value is ${trimmed.length} characters long`), field },
    }
  }
  return { ok: true, value: trimmed }
}

/** Validate one hold operation string against `SRQ-RAT-226`. */
export function validateHoldOperation(
  raw: unknown,
  field: string = HOLD_OPERATION_RULE.field,
  rule: InputRule = HOLD_OPERATION_RULE,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly violation: InputViolation } {
  return validateHoldText(raw, HOLD_OPERATION_MAX_LENGTH, rule, field)
}

/** Validate one lifting answer string against `SRQ-RAT-226`. */
export function validateHoldAnswer(
  raw: unknown,
  field: string = HOLD_ANSWER_RULE.field,
  rule: InputRule = HOLD_ANSWER_RULE,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly violation: InputViolation } {
  return validateHoldText(raw, HOLD_ANSWER_MAX_LENGTH, rule, field)
}

/** Check `requests[index].holds` syntax, lengths, NUL bytes, and intra-request duplicates. */
export function checkRequestHoldsInput(raw: unknown, requestIndex: number): InputViolation[] {
  if (raw === undefined) return []
  const baseField = `requests[${requestIndex}].holds`
  if (!Array.isArray(raw)) {
    return [{ ...violationOf(REQUEST_HOLDS_RULE, JSON.stringify(raw), "must be an array of operation strings"), field: baseField }]
  }
  const violations: InputViolation[] = []
  const seen = new Set<string>()
  for (const [holdIndex, entry] of raw.entries()) {
    const field = `${baseField}[${holdIndex}]`
    const checked = validateHoldOperation(entry, field, REQUEST_HOLDS_RULE)
    if (!checked.ok) {
      violations.push(checked.violation)
      continue
    }
    const normalized = normalizeHoldOperation(checked.value)
    if (seen.has(normalized)) {
      violations.push({
        ...violationOf(REQUEST_HOLDS_RULE, checked.value, "duplicates an earlier hold on the same request"),
        field,
      })
      continue
    }
    seen.add(normalized)
  }
  return violations
}

/** Check top-level `liftHolds` on `read_request` / `request reading`. */
export function checkReadingLiftHoldsInput(raw: unknown, origin?: MessageOrigin): InputViolation[] {
  if (raw === undefined) return []
  const nonEmpty = Array.isArray(raw) ? raw.length > 0 : true
  if (origin === "program" && nonEmpty) {
    return [violationOf(PROGRAM_ORIGIN_LIFT_HOLD_RULE, JSON.stringify(raw))]
  }
  if (!Array.isArray(raw)) {
    return [{ ...violationOf(LIFT_HOLDS_KEYS_RULE, JSON.stringify(raw), "liftHolds must be an array"), field: "liftHolds" }]
  }
  const violations: InputViolation[] = []
  for (const [index, entry] of raw.entries()) {
    const prefix = `liftHolds[${index}]`
    if (!isPlainObject(entry)) {
      violations.push({
        ...violationOf(LIFT_HOLDS_KEYS_RULE, JSON.stringify(entry), "each liftHolds[] entry must be a JSON object"),
        field: prefix,
      })
      continue
    }
    for (const key of Object.keys(entry)) {
      if (entry[key] === undefined) continue
      if (!LIFT_HOLD_KEY_SET.has(key)) {
        violations.push({
          ...violationOf(LIFT_HOLDS_KEYS_RULE, key, unknownKeyHint(key, ALLOWED_LIFT_HOLD_KEYS)),
          field: prefix,
        })
      }
    }
    if (typeof entry.request !== "string" || trimAround(entry.request).length === 0) {
      violations.push({
        ...violationOf(
          LIFT_HOLD_REQUEST_RULE,
          entry.request === undefined ? "(missing)" : String(entry.request),
          entry.request === undefined ? "request is required" : "request is empty",
        ),
        field: `${prefix}.request`,
      })
    }
    const opCheck = validateHoldOperation(entry.operation, `${prefix}.operation`, LIFT_HOLD_OPERATION_RULE)
    if (!opCheck.ok) violations.push(opCheck.violation)
    const answerCheck = validateHoldAnswer(entry.answer, `${prefix}.answer`, LIFT_HOLD_ANSWER_RULE)
    if (!answerCheck.ok) violations.push(answerCheck.violation)
  }
  return violations
}

/** Check unknown keys on an `add_request_hold` payload. */
export function checkAddHoldKeys(raw: Record<string, unknown>): InputViolation[] {
  const violations: InputViolation[] = []
  for (const key of Object.keys(raw)) {
    if (raw[key] === undefined) continue
    if (!ADD_HOLD_KEY_SET.has(key)) {
      violations.push(violationOf(ADD_HOLD_KEYS_RULE, key, unknownKeyHint(key, ALLOWED_ADD_HOLD_KEYS)))
    }
  }
  return violations
}

/** Check unknown keys on a `lift_request_hold` payload. */
export function checkLiftHoldKeys(raw: Record<string, unknown>): InputViolation[] {
  const violations: InputViolation[] = []
  for (const key of Object.keys(raw)) {
    if (raw[key] === undefined) continue
    if (!STANDALONE_LIFT_HOLD_KEY_SET.has(key)) {
      violations.push(violationOf(LIFT_HOLD_KEYS_RULE, key, unknownKeyHint(key, ALLOWED_STANDALONE_LIFT_HOLD_KEYS)))
    }
  }
  return violations
}

/** Build initial `open` `RequestHold[]` entries from validated operation strings. */
export function buildInitialRequestHolds(
  operations: readonly string[] | undefined,
  createdAt: string,
): RequestHold[] | undefined {
  if (!operations || operations.length === 0) return undefined
  return operations.map((operation) => ({
    operation: trimAround(operation),
    state: "open" as const,
    createdAt,
  }))
}
