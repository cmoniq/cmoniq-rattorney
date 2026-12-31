import { randomUUID } from "node:crypto"
import type { GuardAction } from "../core/main-guard.js"
import type { GateResult } from "../core/write-gate.js"
import { VERSION } from "../version.js"
import {
  MAIN_GUARD_ALLOWED,
  MAIN_GUARD_REFUSED,
  PRIMARY_CHECKOUT_ALLOWED,
  PRIMARY_CHECKOUT_REFUSED,
  READ_LIMIT_ALLOWED,
  READ_LIMIT_REFUSED,
  REQUIREMENT_GATE_ALLOWED,
  REQUIREMENT_GATE_REFUSED,
  SCOPE_GATE_ALLOWED,
  SCOPE_GATE_REFUSED,
  WRITE_GATE_ALLOWED,
  WRITE_GATE_REFUSED,
} from "./events.js"
import { getLogger } from "./logger.js"

/** The six IDE hook gates tracked by structured local telemetry. */
export type HookGateName =
  | "write_gate"
  | "main_guard"
  | "primary_checkout_guard"
  | "scope_gate"
  | "requirement_coverage"
  | "read_limit"

/** Whether a gate check allowed or refused the tool call. */
export type HookGateOutcome = "allowed" | "refused"

/** Traffic mode recorded on every telemetry event so reports keep work kinds separate. */
export type HookGateMode = "interactive" | "batch" | "audit" | "test"

/** Allowed traffic modes in canonical lowercase form. */
export const HOOK_GATE_MODES: readonly HookGateMode[] = ["interactive", "batch", "audit", "test"] as const

/** Stable, enum-only reasons for IDE hook gate outcomes (never free-form text or commands). */
export type HookGateReason =
  | "allowed"
  | "no_record"
  | "chat_only"
  | "state_reading"
  | "state_blocked"
  | "state_question"
  | "state_unvalidated"
  | "write_gate_refused"
  | "main_branch_block"
  | "main_branch_warn"
  | "primary_checkout_write"
  | "primary_checkout_opaque"
  | "primary_checkout_warn"
  | "scope_conflict"
  | "shared_file_scope_conflict"
  | "allowed_with_advisory"
  | "stale_requirement_context"
  | "missing_requirement_coverage"
  | "allowed_unchecked"
  | "read_limit_exceeded"
  | "within_read_limit"
  | "no_confirmed_warning"

/** Maximum length for sanitized identifier fields (`origin`, `work_key`). */
const MAX_IDENTIFIER_LENGTH = 160

/** Patterns that indicate credentials, tokens, or URL secrets; never allowed in telemetry identifiers. */
const SENSITIVE_VALUE_PATTERN =
  /(?:bearer\s+\S+|basic\s+\S+|(?:api[_-]?key|token|secret|password|passwd|auth)\s*[:=]\s*\S+|(?:sk|pk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs])[_-][A-Za-z0-9_-]{8,}|https?:\/\/[^/\s:@]+:[^/\s@]+@)/i

/** Identifier characters permitted in sanitized `origin` and `work_key` values. */
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:/-]+$/

/** Redacted placeholder when an identifier fails privacy checks. */
const REDACTED_IDENTIFIER = "[redacted]"

interface GateDescriptor {
  readonly operation: string
  readonly refusedEvent: string
  readonly allowedEvent: string
}

const GATE_DESCRIPTORS: Readonly<Record<HookGateName, GateDescriptor>> = {
  write_gate: {
    operation: "hook.write_gate",
    refusedEvent: WRITE_GATE_REFUSED,
    allowedEvent: WRITE_GATE_ALLOWED,
  },
  main_guard: {
    operation: "hook.main_guard",
    refusedEvent: MAIN_GUARD_REFUSED,
    allowedEvent: MAIN_GUARD_ALLOWED,
  },
  primary_checkout_guard: {
    operation: "hook.primary_checkout_guard",
    refusedEvent: PRIMARY_CHECKOUT_REFUSED,
    allowedEvent: PRIMARY_CHECKOUT_ALLOWED,
  },
  scope_gate: {
    operation: "hook.scope_gate",
    refusedEvent: SCOPE_GATE_REFUSED,
    allowedEvent: SCOPE_GATE_ALLOWED,
  },
  requirement_coverage: {
    operation: "hook.requirement_coverage",
    refusedEvent: REQUIREMENT_GATE_REFUSED,
    allowedEvent: REQUIREMENT_GATE_ALLOWED,
  },
  read_limit: {
    operation: "hook.read_limit",
    refusedEvent: READ_LIMIT_REFUSED,
    allowedEvent: READ_LIMIT_ALLOWED,
  },
}

/** Input to record one structured IDE hook gate evaluation event. */
export interface HookGateTelemetryInput {
  readonly gate: HookGateName
  readonly outcome: HookGateOutcome
  readonly reason: HookGateReason
  /** Known origin (for example the agentic IDE name); omitted when unknown or empty. */
  readonly origin?: string | undefined
  /** Local key identifying the contender's own work (record id or `session:<id>`). */
  readonly workKey: string
  /** Optional explicit traffic mode override. */
  readonly mode?: HookGateMode | undefined
  /** Optional environment source for mode detection. */
  readonly env?: NodeJS.ProcessEnv | undefined
  /** Optional clock override for deterministic tests. */
  readonly now?: (() => Date) | undefined
}

function parseMode(value: string | undefined): HookGateMode | undefined {
  const normalized = value?.trim().toLowerCase()
  return HOOK_GATE_MODES.find((candidate) => candidate === normalized)
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === "1" || normalized === "true" || normalized === "yes"
}

function isTestProcess(): boolean {
  if (process.execArgv.includes("--test")) return true
  return process.argv.some((arg) => /(?:^|[\\/])(?:test[._-].+|.+[._-]test)\.[cm]?[jt]s$/i.test(arg))
}

/**
 * Determine the traffic mode for telemetry separation (`interactive`, `batch`, `audit`, `test`).
 *
 * Precedence: explicit `RATTORNEY_TELEMETRY_MODE` / `RATTORNEY_MODE` > audit flags >
 * batch/worker flags > test-runner markers > default `"interactive"`.
 */
export function resolveTelemetryMode(env: NodeJS.ProcessEnv = process.env): HookGateMode {
  const explicit = parseMode(env.RATTORNEY_TELEMETRY_MODE) ?? parseMode(env.RATTORNEY_MODE)
  if (explicit) return explicit
  if (isTruthyFlag(env.RATTORNEY_AUDIT)) return "audit"
  if (
    isTruthyFlag(env.RATTORNEY_BATCH) ||
    Boolean(env.TASKYBARA_RUN_ID?.trim()) ||
    Boolean(env.TASKYBARA_WORKER?.trim())
  ) {
    return "batch"
  }
  if (
    env.NODE_ENV?.trim().toLowerCase() === "test" ||
    Boolean(env.NODE_TEST_CONTEXT?.trim()) ||
    isTruthyFlag(env.CMON_TEST) ||
    isTestProcess()
  ) {
    return "test"
  }
  return "interactive"
}

/**
 * Sanitize an identifier (`work_key` or `origin`) so prompt text, command lines, tool outputs,
 * credentials, or free-form notes can never leak into structured telemetry events.
 */
function sanitizeIdentifier(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (SENSITIVE_VALUE_PATTERN.test(trimmed)) return REDACTED_IDENTIFIER
  if (trimmed.length > MAX_IDENTIFIER_LENGTH || !SAFE_IDENTIFIER_PATTERN.test(trimmed)) {
    return REDACTED_IDENTIFIER
  }
  return trimmed
}

/**
 * Emit one structured local cmon-logging event for an IDE hook gate evaluation.
 *
 * Fail-open by contract: synchronous, never throws, never delays, never alters gate verdicts,
 * never renews leases, and never mutates tasks.
 */
export function recordHookGateEvent(input: HookGateTelemetryInput): void {
  try {
    const descriptor = GATE_DESCRIPTORS[input.gate]
    const eventName = input.outcome === "refused" ? descriptor.refusedEvent : descriptor.allowedEvent
    const utcTime = (input.now ? input.now() : new Date()).toISOString()
    const mode = input.mode ?? resolveTelemetryMode(input.env)
    const origin = sanitizeIdentifier(input.origin)
    const workKey = sanitizeIdentifier(input.workKey) ?? REDACTED_IDENTIFIER
    const fields: Record<string, string> = {
      event: eventName,
      utc_time: utcTime,
      dedup_id: randomUUID(),
      tool_version: VERSION,
      operation: descriptor.operation,
      outcome: input.outcome,
      reason: input.reason,
      ...(origin && origin !== REDACTED_IDENTIFIER ? { origin } : {}),
      work_key: workKey,
      mode,
    }
    const message = input.outcome === "refused" ? "hook gate refused" : "hook gate allowed"
    const logger = getLogger()
    if (input.outcome === "refused") {
      logger.warn(message, fields)
    } else {
      logger.info(message, fields)
    }
  } catch {
    // Fail-open: logging errors must never throw, delay, or alter a gate verdict.
  }
}

/** Map a write-gate refusal result to its stable reason identifier. */
function writeGateRefusalReason(gate: GateResult): HookGateReason {
  if (gate.refusalKind) {
    switch (gate.refusalKind) {
      case "no_record": return "no_record"
      case "chat_only": return "chat_only"
      case "reading": return "state_reading"
      case "blocked": return "state_blocked"
      case "question": return "state_question"
      case "unvalidated": return "state_unvalidated"
    }
  }
  if (gate.state === "none") return "no_record"
  if (gate.reason?.startsWith("REFUSED: the message ") && gate.reason.includes("read-only")) {
    return "chat_only"
  }
  switch (gate.state) {
    case "reading": return "state_reading"
    case "blocked": return "state_blocked"
    case "question": return "state_question"
    case "unvalidated": return "state_unvalidated"
    default: return "write_gate_refused"
  }
}

/** Record the write-gate outcome (refused or allowed) for one tool.before check. */
export function recordWriteGateOutcome(
  gate: GateResult,
  origin: string | undefined,
  workKey: string,
  env?: NodeJS.ProcessEnv,
): void {
  recordHookGateEvent({
    gate: "write_gate",
    outcome: gate.allowed ? "allowed" : "refused",
    reason: gate.allowed ? "allowed" : writeGateRefusalReason(gate),
    origin,
    workKey,
    env,
  })
}

/** Record the main-branch guard outcome (block, warn, or allow) for one tool.before check. */
export function recordMainGuardOutcome(
  action: GuardAction,
  origin: string | undefined,
  workKey: string,
  env?: NodeJS.ProcessEnv,
): void {
  recordHookGateEvent({
    gate: "main_guard",
    outcome: action === "block" ? "refused" : "allowed",
    reason: action === "block" ? "main_branch_block" : action === "warn" ? "main_branch_warn" : "allowed",
    origin,
    workKey,
    env,
  })
}
