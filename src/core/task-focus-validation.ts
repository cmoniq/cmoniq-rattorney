import {
  ALLOWED_FOCUS_STEP_ACTION_KEYS,
  ALLOWED_STEP_CAPABILITY_REF_KEYS,
  ALLOWED_TASK_FOCUS_STEP_KEYS,
  FOCUS_STEP_ACTION_KEYS_RULE,
  FOCUS_STEP_EVIDENCE_RULE,
  FOCUS_STEP_LABEL_MAX_LENGTH,
  FOCUS_STEP_PROFILE_MAX_LENGTH,
  FOCUS_STEP_REASON_RULE,
  FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH,
  TASK_FOCUS_ABILITY_RULE,
  TASK_FOCUS_CAPABILITY_KEYS_RULE,
  TASK_FOCUS_CONFLICT_RULE,
  TASK_FOCUS_LABEL_RULE,
  TASK_FOCUS_PROFILE_RULE,
  TASK_FOCUS_REQUIRED_EVIDENCE_RULE,
  TASK_FOCUS_SEQUENCE_RULE,
  TASK_FOCUS_STEP_KEYS_RULE,
  describeViolations,
  violationOf,
  type InputViolation,
} from "./input-patterns.js"
import type { AbilityCatalogData } from "./task-focus.js"
import { resolveCapabilityRef } from "./task-focus-capabilities.js"
import type { StepCapabilityRef, TaskFocusStep, TaskFocusStepInput } from "./work-model.js"
import type { WorkOutcome } from "./work-outcome.js"

/**
 * Catalog-independent validation and normalization of `taskFocus[]` and `focusStep` inputs
 * (SRQ-RAT-181, SRQ-RAT-143).
 */

const ALLOWED_STEP_KEY_SET = new Set<string>(ALLOWED_TASK_FOCUS_STEP_KEYS)
const ALLOWED_CAP_KEY_SET = new Set<string>(ALLOWED_STEP_CAPABILITY_REF_KEYS)
const ALLOWED_UPDATE_STEP_KEYS = new Set<string>([
  ...ALLOWED_FOCUS_STEP_ACTION_KEYS,
  "taskId",
  "now",
  "sessionId",
  "attempt",
  "force",
])
const PROFILE_PATTERN = new RegExp(TASK_FOCUS_PROFILE_RULE.source ?? "^[^\\s\\0]+$")
const ABILITY_PATTERN = new RegExp(TASK_FOCUS_ABILITY_RULE.source ?? "^(domain|target|use|reminder|skill):[^\\s\\0]+$")

/** Result of validating and normalizing a taskFocus step list (catalog-independent). */
export type TaskFocusValidation =
  | { readonly ok: true; readonly steps: readonly TaskFocusStep[]; readonly warning?: string }
  | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] }

/** Whether creating a task with these attributes requires a non-empty `taskFocus` (SRQ-RAT-181). */
export function taskRequiresFocus(input: { batch?: unknown; chain?: string }): boolean {
  return input.batch !== undefined || input.chain === "audit-plans"
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateTrimmedTextField(
  raw: unknown,
  field: string,
  maxLength: number,
  rule: typeof TASK_FOCUS_LABEL_RULE,
  violations: InputViolation[],
): string | undefined {
  if (typeof raw !== "string") {
    violations.push({ ...violationOf(rule, String(raw ?? ""), "expected a non-empty string"), field })
    return undefined
  }
  if (raw.includes("\0")) {
    violations.push({ ...violationOf(rule, raw, "contains a NUL byte"), field })
    return undefined
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    violations.push({ ...violationOf(rule, raw, `${field.split(".").pop()} is empty`), field })
    return undefined
  }
  if (trimmed.length > maxLength) {
    violations.push({ ...violationOf(rule, trimmed, `is ${trimmed.length} characters long`), field })
    return undefined
  }
  return trimmed
}

function validateProfileSyntax(raw: unknown, field: string, violations: InputViolation[]): string | undefined {
  const trimmed = validateTrimmedTextField(raw, field, FOCUS_STEP_PROFILE_MAX_LENGTH, TASK_FOCUS_PROFILE_RULE, violations)
  if (!trimmed) return undefined
  if (!PROFILE_PATTERN.test(trimmed)) {
    violations.push({
      ...violationOf(TASK_FOCUS_PROFILE_RULE, trimmed, "profile name contains whitespace or NUL"),
      field,
    })
    return undefined
  }
  return trimmed
}

function validateAbilitiesSyntax(raw: unknown, field: string, violations: InputViolation[]): string[] | undefined {
  if (!Array.isArray(raw)) {
    violations.push({
      ...violationOf(TASK_FOCUS_ABILITY_RULE, String(raw), "expected a non-empty array of ability strings"),
      field,
    })
    return undefined
  }
  if (raw.length === 0) {
    violations.push({ ...violationOf(TASK_FOCUS_ABILITY_RULE, "[]", "abilities list cannot be empty"), field })
    return undefined
  }
  const valid: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    const itemField = `${field}[${i}]`
    if (typeof item !== "string") {
      violations.push({ ...violationOf(TASK_FOCUS_ABILITY_RULE, String(item), "expected a typed ability string"), field: itemField })
      continue
    }
    if (item.includes("\0")) {
      violations.push({ ...violationOf(TASK_FOCUS_ABILITY_RULE, item, "contains a NUL byte"), field: itemField })
      continue
    }
    const trimmed = item.trim()
    if (!ABILITY_PATTERN.test(trimmed)) {
      violations.push({ ...violationOf(TASK_FOCUS_ABILITY_RULE, trimmed), field: itemField })
      continue
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      valid.push(trimmed)
    }
  }
  return valid
}

function validateCapabilityRefObject(raw: unknown, field: string, violations: InputViolation[]): StepCapabilityRef | undefined {
  if (!isPlainObject(raw)) {
    violations.push({
      ...violationOf(TASK_FOCUS_CAPABILITY_KEYS_RULE, String(raw), "expected an object with profile and/or abilities"),
      field,
    })
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CAP_KEY_SET.has(key)) {
      violations.push({ ...violationOf(TASK_FOCUS_CAPABILITY_KEYS_RULE, key, `unknown field "${key}"`), field: `${field}.${key}` })
    }
  }
  const profile = raw.profile !== undefined ? validateProfileSyntax(raw.profile, `${field}.profile`, violations) : undefined
  const abilities = raw.abilities !== undefined ? validateAbilitiesSyntax(raw.abilities, `${field}.abilities`, violations) : undefined
  if (raw.profile === undefined && raw.abilities === undefined) {
    violations.push({
      ...violationOf(TASK_FOCUS_CAPABILITY_KEYS_RULE, "{}", "must specify at least one of profile or abilities"),
      field,
    })
    return undefined
  }
  return {
    ...(profile ? { profile } : {}),
    ...(abilities && abilities.length > 0 ? { abilities } : {}),
  }
}

function buildLocalCatalogWarning(steps: readonly TaskFocusStep[], catalog: AbilityCatalogData): string | undefined {
  const missingProfiles = new Set<string>()
  const missingAbilities = new Set<string>()
  const stepFindings: string[] = []
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    for (const [kind, ref] of [["required", step.required], ["recommended", step.recommended]] as const) {
      if (!ref) continue
      const res = resolveCapabilityRef(ref, catalog)
      for (const p of res.missingProfiles) missingProfiles.add(p)
      for (const a of res.missingAbilities) missingAbilities.add(a)
      if (res.missingProfiles.length > 0 || res.missingAbilities.length > 0) {
        const parts: string[] = []
        if (res.missingProfiles.length > 0) parts.push(`profiles: ${res.missingProfiles.join(", ")}`)
        if (res.missingAbilities.length > 0) parts.push(`abilities: ${res.missingAbilities.join(", ")}`)
        stepFindings.push(`#${i + 1} (${step.label}, ${kind}: ${parts.join("; ")})`)
      }
    }
  }
  if (stepFindings.length === 0) return undefined
  const validProfiles = Object.keys(catalog.focusProfiles).sort()
  const details = [`Warning: declared focus-step capabilities are absent from this machine's ability catalog: ${stepFindings.join("; ")}.`]
  if (missingProfiles.size > 0) {
    details.push(`Valid local focus profiles: ${validProfiles.length > 0 ? validProfiles.join(", ") : "(none)"}.`)
  }
  if (missingAbilities.size > 0) {
    details.push(`Valid local abilities: ${catalog.abilities.length > 0 ? catalog.abilities.join(", ") : "(none)"}.`)
  }
  return details.join(" ")
}

/**
 * Validate and normalize an ordered sequence of task focus steps without requiring `abilities.json`.
 */
export function validateTaskFocusSteps(
  rawSteps: readonly TaskFocusStepInput[] | unknown,
  catalog?: AbilityCatalogData,
): TaskFocusValidation {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    const violation = violationOf(
      TASK_FOCUS_SEQUENCE_RULE,
      Array.isArray(rawSteps) ? "[]" : String(rawSteps),
      "a task focus needs at least one focus step with a non-empty label",
    )
    return { ok: false, detail: `REFUSED: invalid taskFocus.\n${describeViolations([violation])}`, violations: [violation] }
  }

  const violations: InputViolation[] = []
  const normalizedSteps: TaskFocusStep[] = []
  for (let i = 0; i < rawSteps.length; i += 1) {
    const stepField = `taskFocus[${i}]`
    const entry = rawSteps[i]
    if (!isPlainObject(entry)) {
      violations.push({
        ...violationOf(TASK_FOCUS_STEP_KEYS_RULE, String(entry), "focus step must be an object with a non-empty label"),
        field: stepField,
      })
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_STEP_KEY_SET.has(key)) {
        violations.push({ ...violationOf(TASK_FOCUS_STEP_KEYS_RULE, key, `unknown field "${key}"`), field: `${stepField}.${key}` })
      }
    }
    const label = validateTrimmedTextField(entry.label, `${stepField}.label`, FOCUS_STEP_LABEL_MAX_LENGTH, TASK_FOCUS_LABEL_RULE, violations) ?? ""
    const requiredEvidence =
      entry.requiredEvidence !== undefined
        ? validateTrimmedTextField(entry.requiredEvidence, `${stepField}.requiredEvidence`, FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH, TASK_FOCUS_REQUIRED_EVIDENCE_RULE, violations)
        : undefined
    const structuredRequired = entry.required !== undefined ? validateCapabilityRefObject(entry.required, `${stepField}.required`, violations) : undefined
    const recommended = entry.recommended !== undefined ? validateCapabilityRefObject(entry.recommended, `${stepField}.recommended`, violations) : undefined
    const legacyProfile = entry.profile !== undefined ? validateProfileSyntax(entry.profile, `${stepField}.profile`, violations) : undefined
    const legacyAbilities = entry.abilities !== undefined ? validateAbilitiesSyntax(entry.abilities, `${stepField}.abilities`, violations) : undefined

    if (entry.profile !== undefined && isPlainObject(entry.required) && entry.required.profile !== undefined) {
      violations.push({
        ...violationOf(TASK_FOCUS_CONFLICT_RULE, String(entry.profile), "both top-level profile and required.profile are set; keep only required.profile"),
        field: `${stepField}.profile`,
      })
    }
    if (entry.abilities !== undefined && isPlainObject(entry.required) && entry.required.abilities !== undefined) {
      violations.push({
        ...violationOf(TASK_FOCUS_CONFLICT_RULE, JSON.stringify(entry.abilities), "both top-level abilities and required.abilities are set; keep only required.abilities"),
        field: `${stepField}.abilities`,
      })
    }

    const reqProfile = structuredRequired?.profile ?? legacyProfile
    const reqAbilities = structuredRequired?.abilities ?? legacyAbilities
    const required: StepCapabilityRef | undefined =
      reqProfile || (reqAbilities && reqAbilities.length > 0)
        ? { ...(reqProfile ? { profile: reqProfile } : {}), ...(reqAbilities && reqAbilities.length > 0 ? { abilities: reqAbilities } : {}) }
        : undefined

    normalizedSteps.push({
      label,
      ...(requiredEvidence !== undefined ? { requiredEvidence } : {}),
      ...(required ? { required } : {}),
      ...(recommended ? { recommended } : {}),
      status: "pending",
    })
  }

  if (violations.length > 0) {
    return { ok: false, detail: `REFUSED: invalid taskFocus.\n${describeViolations(violations)}`, violations }
  }
  const warning = catalog ? buildLocalCatalogWarning(normalizedSteps, catalog) : undefined
  return { ok: true, steps: normalizedSteps, ...(warning ? { warning } : {}) }
}

/** Validate raw `focusStep` action payload keys and NUL-byte rules before mutating task state. */
export function validateFocusStepActionEnvelope(
  params: Record<string, unknown>,
): WorkOutcome<never> | undefined {
  const unknown: InputViolation[] = []
  for (const key of Object.keys(params)) {
    if (!ALLOWED_UPDATE_STEP_KEYS.has(key)) {
      unknown.push({
        ...violationOf(FOCUS_STEP_ACTION_KEYS_RULE, key, `unknown field "${key}"`),
        field: `focusStep.${key}`,
      })
    }
  }
  if (unknown.length > 0) {
    return { ok: false, reason: "invalid-target", detail: `REFUSED: invalid focusStep.\n${describeViolations(unknown)}`, violations: unknown }
  }
  if (typeof params.evidence === "string" && params.evidence.includes("\0")) {
    const v = violationOf(FOCUS_STEP_EVIDENCE_RULE, params.evidence, "contains a NUL byte")
    return { ok: false, reason: "invalid-target", detail: `REFUSED: invalid focusStep.\n${describeViolations([v])}`, violations: [v] }
  }
  if (typeof params.reason === "string" && params.reason.includes("\0")) {
    const v = violationOf(FOCUS_STEP_REASON_RULE, params.reason, "contains a NUL byte")
    return { ok: false, reason: "invalid-target", detail: `REFUSED: invalid focusStep.\n${describeViolations([v])}`, violations: [v] }
  }
  return undefined
}
