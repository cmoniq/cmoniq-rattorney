import type { InputRule } from "./input-patterns.js"

/**
 * Single-source `handoff` input specification rules (SRQ-RAT-143, SRQ-RAT-210).
 *
 * Mirrors `task-focus-input-rules.ts` so `input-patterns.ts` stays focused and under the
 * 400-line audit-material limit while every schema, CLI parser, and engine validator shares
 * one definition of handoff keys, lengths, and regexes.
 */

export const HANDOFF_SUMMARY_MAX_LENGTH = 240
export const HANDOFF_HOST_MAX_LENGTH = 64
export const ALLOWED_HANDOFF_KEYS = ["to", "summary", "host", "after"] as const

export const HANDOFF_KEYS_RULE: InputRule = {
  field: "handoff",
  rule: `only recognized handoff keys are allowed: ${ALLOWED_HANDOFF_KEYS.join(", ")}`,
  example: '{"to":"agent","host":"workstation-b","after":"2026-12-29T22:22:18Z","summary":"Verify 24h check history on build-host and close."}',
}

export const HANDOFF_ACTOR_RULE: InputRule = {
  field: "handoff.to",
  rule: 'must be "agent" or "human"',
  example: "agent",
}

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

export const HANDOFF_INPUT_RULES: readonly InputRule[] = [
  HANDOFF_KEYS_RULE,
  HANDOFF_ACTOR_RULE,
  HANDOFF_SUMMARY_RULE,
  HANDOFF_HOST_RULE,
  HANDOFF_AFTER_RULE,
]
