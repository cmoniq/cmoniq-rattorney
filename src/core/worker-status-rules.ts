import type { InputRule } from "./input-patterns.js"

/**
 * Single-source input rules and constants for external worker status heartbeats (`SRQ-RAT-230`).
 */

export const WORKER_STATUS_SCHEMA_VERSION = 1

export const WORKER_STATES = ["running", "idle", "paused", "degraded"] as const
export type WorkerState = (typeof WORKER_STATES)[number]

export const WORKER_ID_PATTERN = "^[a-z0-9][a-z0-9._-]{0,63}$"
export const WORKER_ID_RE = new RegExp(WORKER_ID_PATTERN)

export const WORKER_ID_MAX_LENGTH = 64
export const WORKER_LABEL_MAX_LENGTH = 80
export const WORKER_HOST_MAX_LENGTH = 64
export const WORKER_ACTIVE_TASK_ID_MAX_LENGTH = 200
export const WORKER_SUMMARY_MAX_LENGTH = 240
export const WORKER_MAX_ATTRIBUTES = 6
export const WORKER_ATTR_LABEL_MAX_LENGTH = 32
export const WORKER_ATTR_VALUE_MAX_LENGTH = 64
export const WORKER_URL_MAX_LENGTH = 2048
export const WORKER_STALE_AFTER_MIN_SECONDS = 10
export const WORKER_STALE_AFTER_MAX_SECONDS = 86400
/** Default staleness threshold (5 minutes) when a worker omits `staleAfterSeconds`. */
export const DEFAULT_WORKER_STALE_AFTER_SECONDS = 300

export const ALLOWED_WORKER_PAYLOAD_KEYS = [
  "label",
  "host",
  "state",
  "activeTaskId",
  "summary",
  "attributes",
  "url",
  "staleAfterSeconds",
] as const

export const WORKER_ID_RULE: InputRule = {
  field: "worker.id",
  source: WORKER_ID_PATTERN,
  maxLength: WORKER_ID_MAX_LENGTH,
  rule: `matches ${WORKER_ID_PATTERN} (1 to ${WORKER_ID_MAX_LENGTH} trimmed characters without slashes or whitespace)`,
  example: "worker-ci-01",
}

export const WORKER_KEYS_RULE: InputRule = {
  field: "worker",
  rule: `only recognized worker status keys are allowed: ${ALLOWED_WORKER_PAYLOAD_KEYS.join(", ")} (heartbeatAt is stamped by the server)`,
  example: '{"label":"Autonomous runner","host":"build-host-1","state":"running","summary":"Running test suite","staleAfterSeconds":4200}',
}

export const WORKER_LABEL_RULE: InputRule = {
  field: "worker.label",
  maxLength: WORKER_LABEL_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${WORKER_LABEL_MAX_LENGTH} characters without NUL bytes`,
  example: "Autonomous runner",
}

export const WORKER_HOST_RULE: InputRule = {
  field: "worker.host",
  maxLength: WORKER_HOST_MAX_LENGTH,
  rule: `optional non-empty trimmed whitespace-free string of 1 to ${WORKER_HOST_MAX_LENGTH} characters without NUL bytes`,
  example: "build-host-1",
}

export const WORKER_STATE_RULE: InputRule = {
  field: "worker.state",
  rule: `must be one of: ${WORKER_STATES.join(", ")}`,
  example: "running",
}

export const WORKER_ACTIVE_TASK_ID_RULE: InputRule = {
  field: "worker.activeTaskId",
  maxLength: WORKER_ACTIVE_TASK_ID_MAX_LENGTH,
  rule: `optional non-empty trimmed whitespace-free string of 1 to ${WORKER_ACTIVE_TASK_ID_MAX_LENGTH} characters without NUL bytes (or null to clear)`,
  example: "task:2026-12-30T13-32-08-317Z-example",
}

export const WORKER_SUMMARY_RULE: InputRule = {
  field: "worker.summary",
  maxLength: WORKER_SUMMARY_MAX_LENGTH,
  rule: `optional non-empty trimmed string of 1 to ${WORKER_SUMMARY_MAX_LENGTH} characters without NUL bytes (or null to clear)`,
  example: "Running test suite",
}

export const WORKER_ATTRIBUTES_RULE: InputRule = {
  field: "worker.attributes",
  rule: `optional array of at most ${WORKER_MAX_ATTRIBUTES} objects carrying only non-empty trimmed label (1 to ${WORKER_ATTR_LABEL_MAX_LENGTH} chars) and value (1 to ${WORKER_ATTR_VALUE_MAX_LENGTH} chars) without NUL bytes`,
  example: '[{"label":"Mode","value":"autonomous"}]',
}

export const WORKER_URL_RULE: InputRule = {
  field: "worker.url",
  maxLength: WORKER_URL_MAX_LENGTH,
  rule: `optional valid http:// or https:// URL of 1 to ${WORKER_URL_MAX_LENGTH} characters without NUL bytes or whitespace`,
  example: "https://ci.example/workers/worker-ci-01",
}

export const WORKER_STALE_AFTER_RULE: InputRule = {
  field: "worker.staleAfterSeconds",
  rule: `optional integer between ${WORKER_STALE_AFTER_MIN_SECONDS} and ${WORKER_STALE_AFTER_MAX_SECONDS}`,
  example: "4200",
}

export const WORKER_STATUS_INPUT_RULES: readonly InputRule[] = [
  WORKER_ID_RULE,
  WORKER_KEYS_RULE,
  WORKER_LABEL_RULE,
  WORKER_HOST_RULE,
  WORKER_STATE_RULE,
  WORKER_ACTIVE_TASK_ID_RULE,
  WORKER_SUMMARY_RULE,
  WORKER_ATTRIBUTES_RULE,
  WORKER_URL_RULE,
  WORKER_STALE_AFTER_RULE,
]
