import type { InputRule, InputViolation } from "./input-patterns.js"
import { isSafeHttpUrl } from "./task-link-rules.js"
import {
  ALLOWED_WORKER_PAYLOAD_KEYS,
  DEFAULT_WORKER_STALE_AFTER_SECONDS,
  WORKER_ACTIVE_TASK_ID_MAX_LENGTH,
  WORKER_ACTIVE_TASK_ID_RULE,
  WORKER_ATTR_LABEL_MAX_LENGTH,
  WORKER_ATTR_VALUE_MAX_LENGTH,
  WORKER_ATTRIBUTES_RULE,
  WORKER_HOST_MAX_LENGTH,
  WORKER_HOST_RULE,
  WORKER_ID_RE,
  WORKER_ID_RULE,
  WORKER_KEYS_RULE,
  WORKER_LABEL_MAX_LENGTH,
  WORKER_LABEL_RULE,
  WORKER_MAX_ATTRIBUTES,
  WORKER_STALE_AFTER_MAX_SECONDS,
  WORKER_STALE_AFTER_MIN_SECONDS,
  WORKER_STALE_AFTER_RULE,
  WORKER_STATE_RULE,
  WORKER_STATES,
  WORKER_STATUS_SCHEMA_VERSION,
  WORKER_SUMMARY_MAX_LENGTH,
  WORKER_SUMMARY_RULE,
  WORKER_URL_RULE,
  type WorkerState,
} from "./worker-status-rules.js"

export * from "./worker-status-rules.js"

const WHITESPACE_RE = /\s/
const ALLOWED_WORKER_PAYLOAD_KEY_SET = new Set<string>(ALLOWED_WORKER_PAYLOAD_KEYS)
const ALLOWED_WORKER_ATTR_KEY_SET = new Set<string>(["label", "value"])

/** One plain display attribute chip on an external worker status record. */
export interface WorkerAttribute {
  readonly label: string
  readonly value: string
}

/** Stored overwritable status record for one external autonomous worker. */
export interface WorkerStatus {
  readonly id: string
  readonly schemaVersion: number
  readonly type: "worker-status"
  readonly label: string
  readonly host?: string
  readonly state: WorkerState
  readonly activeTaskId?: string
  readonly summary?: string
  readonly attributes?: readonly WorkerAttribute[]
  readonly url?: string
  readonly staleAfterSeconds?: number
  /** Server-stamped UTC ISO-8601 receipt time of the latest heartbeat. */
  readonly heartbeatAt: string
}

/** Enriched read view returned by `GET /supervise/workers` and `GET /api/workers`. */
export interface WorkerStatusView extends WorkerStatus {
  readonly ageSeconds: number
  readonly effectiveStaleAfterSeconds: number
  readonly stale: boolean
  readonly activeTaskShortId?: string
  readonly activeTaskTitle?: string
}

/** Deep-copy a worker status record so callers cannot mutate stored copies. */
export function cloneWorkerStatus(worker: WorkerStatus): WorkerStatus {
  return {
    ...worker,
    ...(worker.attributes ? { attributes: worker.attributes.map((a) => ({ ...a })) } : {}),
  }
}

function violation(rule: InputRule, value: unknown): InputViolation {
  return {
    field: rule.field,
    value: typeof value === "string" ? value : JSON.stringify(value),
    rule: rule.rule,
    example: rule.example,
  }
}

type FailResult = { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] }
type CheckResult<T> = { readonly ok: true; readonly value: T } | FailResult

function fail(rule: InputRule, value: unknown, detail: string): FailResult {
  return { ok: false, detail, violations: [violation(rule, value)] }
}

/** Validate a worker id path segment. */
export function validateWorkerId(
  raw: unknown,
): { readonly ok: true; readonly id: string } | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] } {
  if (typeof raw !== "string") {
    return { ok: false, detail: `Invalid worker id: ${WORKER_ID_RULE.rule}.`, violations: [violation(WORKER_ID_RULE, raw)] }
  }
  const trimmed = raw.trim()
  if (!WORKER_ID_RE.test(trimmed)) {
    return {
      ok: false,
      detail: `Invalid worker id "${trimmed}": ${WORKER_ID_RULE.rule} (e.g. "${WORKER_ID_RULE.example}").`,
      violations: [violation(WORKER_ID_RULE, trimmed)],
    }
  }
  return { ok: true, id: trimmed }
}

function parseOptionalStringField(
  raw: unknown,
  rule: InputRule,
  maxLen: number,
  noWhitespace: boolean,
): CheckResult<string | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== "string" || raw.includes("\0")) {
    return fail(rule, raw, `Invalid ${rule.field}: ${rule.rule}.`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen || (noWhitespace && WHITESPACE_RE.test(trimmed))) {
    return fail(rule, trimmed, `Invalid ${rule.field} "${trimmed}": ${rule.rule}.`)
  }
  return { ok: true, value: trimmed }
}

function parseAttributes(raw: unknown): CheckResult<WorkerAttribute[] | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (!Array.isArray(raw) || raw.length > WORKER_MAX_ATTRIBUTES) {
    return fail(WORKER_ATTRIBUTES_RULE, raw, `Invalid worker.attributes: ${WORKER_ATTRIBUTES_RULE.rule}.`)
  }
  const parsed: WorkerAttribute[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return fail(WORKER_ATTRIBUTES_RULE, entry, `Invalid worker.attributes entry: ${WORKER_ATTRIBUTES_RULE.rule}.`)
    }
    const attrObj = entry as Record<string, unknown>
    const badKeys = Object.keys(attrObj).filter((k) => !ALLOWED_WORKER_ATTR_KEY_SET.has(k))
    if (badKeys.length > 0) {
      return fail(WORKER_ATTRIBUTES_RULE, badKeys.join(", "), `Unknown worker attribute field(s): ${badKeys.join(", ")}. ${WORKER_ATTRIBUTES_RULE.rule}.`)
    }
    if (typeof attrObj.label !== "string" || attrObj.label.includes("\0") || typeof attrObj.value !== "string" || attrObj.value.includes("\0")) {
      return fail(WORKER_ATTRIBUTES_RULE, entry, `Invalid worker attribute label/value: ${WORKER_ATTRIBUTES_RULE.rule}.`)
    }
    const attrLabel = attrObj.label.trim()
    const attrValue = attrObj.value.trim()
    if (
      attrLabel.length === 0 ||
      attrLabel.length > WORKER_ATTR_LABEL_MAX_LENGTH ||
      attrValue.length === 0 ||
      attrValue.length > WORKER_ATTR_VALUE_MAX_LENGTH
    ) {
      return fail(WORKER_ATTRIBUTES_RULE, entry, `Invalid worker attribute length: ${WORKER_ATTRIBUTES_RULE.rule}.`)
    }
    parsed.push({ label: attrLabel, value: attrValue })
  }
  return { ok: true, value: parsed.length > 0 ? parsed : undefined }
}

/** Validate a `PUT /supervise/workers/:id` payload and stamp `heartbeatAt` server-side. */
export function validateWorkerStatusInput(
  rawId: unknown,
  rawBody: unknown,
  now: Date = new Date(),
): { readonly ok: true; readonly worker: WorkerStatus } | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] } {
  const checkedId = validateWorkerId(rawId)
  if (!checkedId.ok) return checkedId

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return fail(WORKER_KEYS_RULE, rawBody, `Invalid worker status payload: expected a JSON object. ${WORKER_KEYS_RULE.rule}.`)
  }
  const obj = rawBody as Record<string, unknown>
  const unknownKeys = Object.keys(obj).filter((k) => !ALLOWED_WORKER_PAYLOAD_KEY_SET.has(k))
  if (unknownKeys.length > 0) {
    return fail(WORKER_KEYS_RULE, unknownKeys.join(", "), `Unknown worker status field(s): ${unknownKeys.join(", ")}. ${WORKER_KEYS_RULE.rule}.`)
  }

  const label = parseOptionalStringField(obj.label, WORKER_LABEL_RULE, WORKER_LABEL_MAX_LENGTH, false)
  if (!label.ok || !label.value) {
    return label.ok ? fail(WORKER_LABEL_RULE, obj.label, `Invalid worker.label: ${WORKER_LABEL_RULE.rule}.`) : label
  }

  const rawState = typeof obj.state === "string" ? obj.state.trim() : obj.state
  if (typeof rawState !== "string" || !(WORKER_STATES as readonly string[]).includes(rawState)) {
    return fail(WORKER_STATE_RULE, obj.state, `Invalid worker.state "${String(obj.state)}": ${WORKER_STATE_RULE.rule}.`)
  }
  const host = parseOptionalStringField(obj.host, WORKER_HOST_RULE, WORKER_HOST_MAX_LENGTH, true)
  if (!host.ok) return host
  const activeTaskId = parseOptionalStringField(obj.activeTaskId, WORKER_ACTIVE_TASK_ID_RULE, WORKER_ACTIVE_TASK_ID_MAX_LENGTH, true)
  if (!activeTaskId.ok) return activeTaskId
  const summary = parseOptionalStringField(obj.summary, WORKER_SUMMARY_RULE, WORKER_SUMMARY_MAX_LENGTH, false)
  if (!summary.ok) return summary
  const attributes = parseAttributes(obj.attributes)
  if (!attributes.ok) return attributes

  let url: string | undefined
  if (obj.url !== undefined && obj.url !== null) {
    if (typeof obj.url !== "string" || !isSafeHttpUrl(obj.url.trim())) {
      return fail(WORKER_URL_RULE, obj.url, `Invalid worker.url "${String(obj.url)}": ${WORKER_URL_RULE.rule}.`)
    }
    url = obj.url.trim()
  }

  let staleAfterSeconds: number | undefined
  if (obj.staleAfterSeconds !== undefined && obj.staleAfterSeconds !== null) {
    if (
      typeof obj.staleAfterSeconds !== "number" ||
      !Number.isInteger(obj.staleAfterSeconds) ||
      obj.staleAfterSeconds < WORKER_STALE_AFTER_MIN_SECONDS ||
      obj.staleAfterSeconds > WORKER_STALE_AFTER_MAX_SECONDS
    ) {
      return fail(WORKER_STALE_AFTER_RULE, obj.staleAfterSeconds, `Invalid worker.staleAfterSeconds "${String(obj.staleAfterSeconds)}": ${WORKER_STALE_AFTER_RULE.rule}.`)
    }
    staleAfterSeconds = obj.staleAfterSeconds
  }

  return {
    ok: true,
    worker: {
      id: checkedId.id,
      schemaVersion: WORKER_STATUS_SCHEMA_VERSION,
      type: "worker-status",
      label: label.value,
      ...(host.value !== undefined ? { host: host.value } : {}),
      state: rawState as WorkerState,
      ...(activeTaskId.value !== undefined ? { activeTaskId: activeTaskId.value } : {}),
      ...(summary.value !== undefined ? { summary: summary.value } : {}),
      ...(attributes.value !== undefined ? { attributes: attributes.value } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(staleAfterSeconds !== undefined ? { staleAfterSeconds } : {}),
      heartbeatAt: now.toISOString(),
    },
  }
}

/** Enrich one stored worker status record with server-computed `ageSeconds`, `stale`, and optional task metadata. */
export function projectWorkerStatusView(
  worker: WorkerStatus,
  nowMs: number,
  taskLookup?: (taskId: string) => { readonly shortId: string; readonly title: string } | undefined,
): WorkerStatusView {
  const hbMs = Date.parse(worker.heartbeatAt)
  const elapsedMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : Number.POSITIVE_INFINITY
  const ageSeconds = Number.isFinite(elapsedMs) ? Math.floor(elapsedMs / 1000) : Number.MAX_SAFE_INTEGER
  const effectiveStaleAfterSeconds = worker.staleAfterSeconds ?? DEFAULT_WORKER_STALE_AFTER_SECONDS
  const stale = !Number.isFinite(hbMs) || elapsedMs > effectiveStaleAfterSeconds * 1000
  const matchedTask = worker.activeTaskId && taskLookup ? taskLookup(worker.activeTaskId) : undefined
  return {
    ...cloneWorkerStatus(worker),
    ageSeconds,
    effectiveStaleAfterSeconds,
    stale,
    ...(matchedTask ? { activeTaskShortId: matchedTask.shortId, activeTaskTitle: matchedTask.title } : {}),
  }
}
