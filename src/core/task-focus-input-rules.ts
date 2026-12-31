import type { InputRule } from "./input-patterns.js"

/**
 * Single-source `taskFocus[]` and `focusStep` input specification rules (SRQ-RAT-143, SRQ-RAT-181).
 *
 * Mirrors `request-hold-model.ts` so `input-patterns.ts` stays focused and every tool schema,
 * CLI parser, and engine validator shares one definition of keys, limits, and regexes.
 */

export const FOCUS_STEP_LABEL_MAX_LENGTH = 240
export const FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH = 240
export const FOCUS_STEP_PROFILE_MAX_LENGTH = 128

export const ALLOWED_TASK_FOCUS_STEP_KEYS = [
  "label",
  "requiredEvidence",
  "required",
  "recommended",
  "profile",
  "abilities",
] as const

export const ALLOWED_STEP_CAPABILITY_REF_KEYS = ["profile", "abilities"] as const
export const ALLOWED_FOCUS_STEP_ACTION_KEYS = ["step", "action", "evidence", "reason"] as const

export const TASK_FOCUS_SEQUENCE_RULE: InputRule = {
  field: "taskFocus",
  rule: "non-empty array of focus-step objects",
  example: '[{"label":"Verify migration against a copy","requiredEvidence":"Dry-run log and row counts from a copy"}]',
}

export const TASK_FOCUS_STEP_KEYS_RULE: InputRule = {
  field: "taskFocus[]",
  rule: `only recognized focus-step keys are allowed: ${ALLOWED_TASK_FOCUS_STEP_KEYS.join(", ")}`,
  example: '{"label":"Verify migration against a copy","requiredEvidence":"Dry-run log","required":{"profile":"batch-implement"}}',
}

export const TASK_FOCUS_LABEL_RULE: InputRule = {
  field: "taskFocus[].label",
  maxLength: FOCUS_STEP_LABEL_MAX_LENGTH,
  rule: `required non-empty trimmed string of 1 to ${FOCUS_STEP_LABEL_MAX_LENGTH} characters without NUL bytes`,
  example: "Verify migration against a copy",
}

export const TASK_FOCUS_REQUIRED_EVIDENCE_RULE: InputRule = {
  field: "taskFocus[].requiredEvidence",
  maxLength: FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH,
  rule: `optional non-empty trimmed string of 1 to ${FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH} characters without NUL bytes`,
  example: "Dry-run log and row counts from a copy",
}

export const TASK_FOCUS_CAPABILITY_KEYS_RULE: InputRule = {
  field: "taskFocus[].required",
  rule: `object with only recognized keys (${ALLOWED_STEP_CAPABILITY_REF_KEYS.join(", ")}) carrying at least one of profile or abilities`,
  example: '{"profile":"batch-implement","abilities":["skill:write-good-comments"]}',
}

export const TASK_FOCUS_PROFILE_RULE: InputRule = {
  field: "taskFocus[].required.profile",
  source: "^[^\\s\\0]+$",
  maxLength: FOCUS_STEP_PROFILE_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${FOCUS_STEP_PROFILE_MAX_LENGTH} characters without whitespace or NUL bytes`,
  example: "batch-implement",
}

export const TASK_FOCUS_ABILITY_RULE: InputRule = {
  field: "taskFocus[].required.abilities[]",
  source: "^(domain|target|use|reminder|skill):[^\\s\\0]+$",
  rule: "matches ^(domain|target|use|reminder|skill):[^\\s\\0]+$",
  example: "skill:write-good-comments",
}

export const TASK_FOCUS_CONFLICT_RULE: InputRule = {
  field: "taskFocus[]",
  rule: "cannot combine legacy top-level profile with required.profile or legacy top-level abilities with required.abilities on the same step",
  example: '{"label":"Implement","required":{"profile":"batch-implement","abilities":["skill:write-good-comments"]}}',
}

export const FOCUS_STEP_ACTION_KEYS_RULE: InputRule = {
  field: "focusStep",
  rule: `only recognized focusStep keys are allowed: ${ALLOWED_FOCUS_STEP_ACTION_KEYS.join(", ")}`,
  example: '{"step":1,"action":"conclude","evidence":"Dry-run passed with 0 diff rows."}',
}

export const FOCUS_STEP_EVIDENCE_RULE: InputRule = {
  field: "focusStep.evidence",
  rule: 'non-empty trimmed string without NUL bytes required when action is "conclude"',
  example: "Dry-run passed with 0 diff rows.",
}

export const FOCUS_STEP_REASON_RULE: InputRule = {
  field: "focusStep.reason",
  rule: 'non-empty trimmed string without NUL bytes required when action is "skip"',
  example: "Migration already verified on staging copy.",
}

export const TASK_FOCUS_INPUT_RULES: readonly InputRule[] = [
  TASK_FOCUS_SEQUENCE_RULE,
  TASK_FOCUS_STEP_KEYS_RULE,
  TASK_FOCUS_LABEL_RULE,
  TASK_FOCUS_REQUIRED_EVIDENCE_RULE,
  TASK_FOCUS_CAPABILITY_KEYS_RULE,
  TASK_FOCUS_PROFILE_RULE,
  TASK_FOCUS_ABILITY_RULE,
  TASK_FOCUS_CONFLICT_RULE,
  FOCUS_STEP_ACTION_KEYS_RULE,
  FOCUS_STEP_EVIDENCE_RULE,
  FOCUS_STEP_REASON_RULE,
]
