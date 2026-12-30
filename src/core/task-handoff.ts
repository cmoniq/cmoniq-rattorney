import {
  ALLOWED_HANDOFF_KEYS,
  describeViolations,
  HANDOFF_ACTOR_RULE,
  HANDOFF_AFTER_RULE,
  HANDOFF_HOST_MAX_LENGTH,
  HANDOFF_HOST_RULE,
  HANDOFF_KEYS_RULE,
  HANDOFF_SUMMARY_MAX_LENGTH,
  HANDOFF_SUMMARY_RULE,
  trimAround,
  violationOf,
  type InputViolation,
} from "./input-patterns.js"
import { isValidIsoCalendarDate } from "./task-wakeup.js"
import { isTerminalStatus, type Task, type TaskStatus } from "./work-model.js"
import type { WorkOutcome } from "./work-outcome.js"

/** Structured task handoffs (`SRQ-RAT-210`, `SRQ-RAT-211`), orthogonal to stored `TaskStatus`. */
export type TaskHandoffActor = "agent" | "human"
export const HANDOFF_ACTORS: readonly TaskHandoffActor[] = ["agent", "human"]

const HANDOFF_ACTOR_SET: ReadonlySet<string> = new Set(HANDOFF_ACTORS)
const HANDOFF_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_HANDOFF_KEYS)
const ISO_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_TZ_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](\d{2}):(\d{2}))$/
const WHITESPACE_RE = /\s/

/** Caller-supplied fields for a structured handoff (`SRQ-RAT-210`). */
export interface TaskHandoffInput {
  readonly to: TaskHandoffActor
  readonly summary: string
  readonly host?: string
  readonly after?: string
}

/** Persisted structured handoff stored on an unfinished `Task` (`SRQ-RAT-210`). */
export interface TaskHandoff extends TaskHandoffInput {
  readonly at: string
  readonly fromSession?: string
}

export type TaskHandoffValidation =
  | { readonly ok: true; readonly value: TaskHandoffInput }
  | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] }

/** Parse `YYYY-MM-DD` (as `00:00:00.000Z`) or timezone-qualified ISO-8601 timestamp into epoch ms. */
export function parseHandoffAfterMs(after: string | undefined): number | undefined {
  if (typeof after !== "string") return undefined
  const trimmed = trimAround(after)
  if (!trimmed) return undefined
  const dateMatch = ISO_CALENDAR_DATE_RE.exec(trimmed)
  if (dateMatch) {
    if (!isValidIsoCalendarDate(trimmed)) return undefined
    return Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]))
  }
  const tsMatch = ISO_TZ_TIMESTAMP_RE.exec(trimmed)
  if (!tsMatch) return undefined
  if (!isValidIsoCalendarDate(`${tsMatch[1]}-${tsMatch[2]}-${tsMatch[3]}`)) return undefined
  const hour = Number(tsMatch[4])
  const minute = Number(tsMatch[5])
  const second = tsMatch[6] !== undefined ? Number(tsMatch[6]) : 0
  if (hour > 23 || minute > 59 || second > 59) return undefined
  if (tsMatch[8] !== "Z" && (Number(tsMatch[9]) > 23 || Number(tsMatch[10]) > 59)) return undefined
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) ? undefined : parsed
}

/** Validate and normalize caller-supplied `TaskHandoffInput` against `SRQ-RAT-210` and `SRQ-RAT-143`. */
export function validateTaskHandoffInput(raw: unknown): TaskHandoffValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    const violations = [violationOf(HANDOFF_KEYS_RULE, String(raw), "handoff must be an object")]
    return { ok: false, detail: `Invalid structured handoff:\n${describeViolations(violations)}`, violations }
  }
  const obj = raw as Record<string, unknown>
  const violations: InputViolation[] = []
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined && !HANDOFF_KEY_SET.has(key)) {
      violations.push(violationOf(HANDOFF_KEYS_RULE, key, `unknown field "${key}"`))
    }
  }

  let to: TaskHandoffActor | undefined
  if (typeof obj.to !== "string" || !HANDOFF_ACTOR_SET.has(trimAround(obj.to))) {
    violations.push(
      violationOf(HANDOFF_ACTOR_RULE, obj.to === undefined ? "(missing)" : String(obj.to), obj.to === undefined ? "handoff.to is required" : undefined),
    )
  } else {
    to = trimAround(obj.to) as TaskHandoffActor
  }

  let summary: string | undefined
  if (typeof obj.summary !== "string") {
    violations.push(violationOf(HANDOFF_SUMMARY_RULE, obj.summary === undefined ? "(missing)" : String(obj.summary), "handoff.summary is required"))
  } else {
    const trimmed = trimAround(obj.summary)
    if (!trimmed) violations.push(violationOf(HANDOFF_SUMMARY_RULE, obj.summary, "handoff.summary is empty"))
    else if (trimmed.length > HANDOFF_SUMMARY_MAX_LENGTH) {
      violations.push(violationOf(HANDOFF_SUMMARY_RULE, trimmed, `the value is ${trimmed.length} characters long`))
    } else summary = trimmed
  }

  let host: string | undefined
  if (obj.host !== undefined) {
    if (typeof obj.host !== "string") {
      violations.push(violationOf(HANDOFF_HOST_RULE, String(obj.host), "handoff.host must be a string"))
    } else {
      const trimmed = trimAround(obj.host)
      if (!trimmed) violations.push(violationOf(HANDOFF_HOST_RULE, obj.host, "handoff.host is empty"))
      else if (trimmed.length > HANDOFF_HOST_MAX_LENGTH) {
        violations.push(violationOf(HANDOFF_HOST_RULE, trimmed, `the value is ${trimmed.length} characters long`))
      } else if (WHITESPACE_RE.test(trimmed)) {
        violations.push(violationOf(HANDOFF_HOST_RULE, trimmed, "handoff.host must not contain whitespace"))
      } else host = trimmed
    }
  }

  let after: string | undefined
  if (obj.after !== undefined) {
    if (typeof obj.after !== "string") {
      violations.push(violationOf(HANDOFF_AFTER_RULE, String(obj.after), "handoff.after must be a string"))
    } else {
      const trimmed = trimAround(obj.after)
      if (parseHandoffAfterMs(trimmed) === undefined) {
        const hint = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)
          ? "missing timezone qualifier (append Z or ±HH:MM)"
          : "not a valid YYYY-MM-DD date or timezone-qualified ISO-8601 timestamp"
        violations.push(violationOf(HANDOFF_AFTER_RULE, trimmed, hint))
      } else after = trimmed
    }
  }

  if (violations.length > 0 || !to || !summary) {
    return { ok: false, detail: `Invalid structured handoff:\n${describeViolations(violations)}`, violations }
  }
  return { ok: true, value: { to, summary, ...(host !== undefined ? { host } : {}), ...(after !== undefined ? { after } : {}) } }
}

/** Build a persisted `TaskHandoff` with engine-recorded timestamp and optional source session. */
export function buildTaskHandoff(input: TaskHandoffInput, at: string, fromSession?: string): TaskHandoff {
  const session = typeof fromSession === "string" ? trimAround(fromSession) : ""
  return {
    to: input.to,
    summary: input.summary,
    ...(input.host !== undefined ? { host: input.host } : {}),
    ...(input.after !== undefined ? { after: input.after } : {}),
    at,
    ...(session ? { fromSession: session } : {}),
  }
}

/** Deep-copy a stored `TaskHandoff` so callers never alias persisted fields. */
export function cloneTaskHandoff(handoff: TaskHandoff): TaskHandoff {
  return {
    to: handoff.to,
    summary: handoff.summary,
    ...(handoff.host !== undefined ? { host: handoff.host } : {}),
    ...(handoff.after !== undefined ? { after: handoff.after } : {}),
    at: handoff.at,
    ...(handoff.fromSession !== undefined ? { fromSession: handoff.fromSession } : {}),
  }
}

/** Whether two optional `TaskHandoff` records are structurally identical. */
export function handoffEqual(a: TaskHandoff | undefined, b: TaskHandoff | undefined): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  return (
    a.to === b.to &&
    a.summary === b.summary &&
    (a.host ?? "") === (b.host ?? "") &&
    (a.after ?? "") === (b.after ?? "") &&
    a.at === b.at &&
    (a.fromSession ?? "") === (b.fromSession ?? "")
  )
}

/** Apply a `handoff` update patch (`TaskHandoffInput | null`) onto `next`, returning a refusal outcome if invalid. */
export function applyTaskHandoffPatch(
  next: Task,
  patchHandoff: TaskHandoffInput | null,
  stamp: string,
  sessionId?: string,
): WorkOutcome<Task> | undefined {
  if (isTerminalStatus(next.status)) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task ${next.id} is ${next.status} (terminal) and cannot record or clear a structured handoff.`,
    }
  }
  if (patchHandoff === null) {
    delete next.handoff
    return undefined
  }
  const checked = validateTaskHandoffInput(patchHandoff)
  if (!checked.ok) {
    return { ok: false, reason: "invalid-target", detail: checked.detail, violations: [...checked.violations] }
  }
  next.handoff = buildTaskHandoff(checked.value, stamp, sessionId)
  return undefined
}

/** Validate optional `handoff`, `note`, and `status` fields on an atomic release/handoff call (`SRQ-RAT-210`). */
export function validateReleaseHandoffArgs(params: {
  readonly handoff?: TaskHandoffInput
  readonly note?: string
  readonly status?: TaskStatus
}):
  | { readonly ok: true; readonly handoff?: TaskHandoffInput; readonly noteText?: string }
  | { readonly ok: false; readonly outcome: WorkOutcome<Task> } {
  let handoff: TaskHandoffInput | undefined
  if (params.handoff !== undefined) {
    const checked = validateTaskHandoffInput(params.handoff)
    if (!checked.ok) {
      return {
        ok: false,
        outcome: { ok: false, reason: "invalid-target", detail: checked.detail, violations: [...checked.violations] },
      }
    }
    handoff = checked.value
  }
  let noteText: string | undefined
  if (params.note !== undefined) {
    if (typeof params.note !== "string" || params.note.trim().length === 0) {
      return { ok: false, outcome: { ok: false, reason: "invalid-target", detail: "A handoff note must be a non-empty string." } }
    }
    noteText = params.note.trim()
  }
  if (params.status !== undefined && (isTerminalStatus(params.status) || params.status === "ongoing")) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "invalid-target",
        detail: `Invalid target status "${params.status}" for release/handoff. Allowed statuses: open, backlog, blocked.`,
      },
    }
  }
  return { ok: true, handoff, noteText }
}

/** Whether a structured handoff has an `after` timestamp strictly in the future relative to `nowMs`. */
export function isHandoffFuture(handoff: TaskHandoff | undefined, nowMs: number): boolean {
  if (!handoff?.after) return false
  const afterMs = parseHandoffAfterMs(handoff.after)
  return afterMs !== undefined && nowMs < afterMs
}

/** Whether a structured handoff targets a human actor (`to === "human"`). */
export function isHandoffHuman(handoff: TaskHandoff | undefined): boolean {
  return handoff?.to === "human"
}

/** Whether a structured handoff excludes the task from ready-task listings at `nowMs` (`SRQ-RAT-211`). */
export function isHandoffBlockingReadiness(handoff: TaskHandoff | undefined, nowMs: number): boolean {
  return isHandoffFuture(handoff, nowMs) || isHandoffHuman(handoff)
}

/** Return a loud claim refusal when an active handoff blocks claiming at `nowMs`, or `undefined`. */
export function handoffClaimBlocker(taskId: string, handoff: TaskHandoff | undefined, nowMs: number): string | undefined {
  if (!handoff) return undefined
  const future = isHandoffFuture(handoff, nowMs)
  const human = isHandoffHuman(handoff)
  if (!future && !human) return undefined
  const parts: string[] = []
  if (human) parts.push('targets actor "human"')
  if (future && handoff.after) parts.push(`waits until ${handoff.after}`)
  const summaryNote = handoff.summary ? ` (${handoff.summary})` : ""
  return (
    `Task ${taskId} carries a structured handoff that ${parts.join(" and ")}${summaryNote} and cannot be claimed yet. ` +
    `Pass --ignore-handoff (or ignoreHandoff: true) to override explicitly, or wait until the handoff is due.`
  )
}

/** Validate an optional `handoffTo` filter (`agent` or `human`), refusing unknown values loudly. */
export function validateHandoffToFilter(
  raw: unknown,
): { readonly ok: true; readonly value?: TaskHandoffActor } | { readonly ok: false; readonly detail: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== "string") {
    return { ok: false, detail: `Invalid handoffTo filter "${String(raw)}". Valid values: ${HANDOFF_ACTORS.join(", ")}.` }
  }
  const trimmed = trimAround(raw)
  if (!trimmed || !HANDOFF_ACTOR_SET.has(trimmed)) {
    return { ok: false, detail: `Unknown handoffTo filter "${raw}". Valid values: ${HANDOFF_ACTORS.join(", ")}.` }
  }
  return { ok: true, value: trimmed as TaskHandoffActor }
}

/** Validate an optional `host` filter, refusing blank or whitespace-containing values loudly. */
export function validateHostFilter(
  raw: unknown,
): { readonly ok: true; readonly value?: string } | { readonly ok: false; readonly detail: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== "string") {
    return { ok: false, detail: `Invalid host filter "${String(raw)}". Expected a non-empty host name without whitespace (e.g. "workstation-b").` }
  }
  const trimmed = trimAround(raw)
  if (!trimmed || trimmed.length > HANDOFF_HOST_MAX_LENGTH || WHITESPACE_RE.test(trimmed)) {
    return {
      ok: false,
      detail: `Invalid host filter "${raw}". Expected a non-empty host name of at most ${HANDOFF_HOST_MAX_LENGTH} characters without whitespace (e.g. "workstation-b").`,
    }
  }
  return { ok: true, value: trimmed }
}

/** Check whether a task matches optional `handoffTo` and `host` filters (`SRQ-RAT-211`). */
export function matchesTaskHandoffFilter(
  task: Pick<Task, "handoff">,
  filter: { readonly handoffTo?: TaskHandoffActor; readonly host?: string; readonly readyMode?: boolean },
): boolean {
  if (filter.handoffTo !== undefined && task.handoff?.to !== filter.handoffTo) return false
  if (filter.host !== undefined) {
    const taskHost = task.handoff?.host
    if (filter.readyMode ? taskHost !== undefined && taskHost !== filter.host : taskHost !== filter.host) return false
  }
  return true
}
