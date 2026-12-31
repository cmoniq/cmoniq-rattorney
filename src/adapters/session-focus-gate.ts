import { randomUUID } from "node:crypto"
import {
  readAbilityCatalogWithProfiles,
  readFocus,
  resolveFocusInput,
  writeFocus,
  type FocusInputResolution,
  type WorkFocus,
} from "@cmoniq/cmoniq-ide-adapter"
import type { FeaturesConfig } from "../charter/features.js"
import type { RequestContractEngine } from "../core/engine.js"
import {
  buildFocusReadingReminder,
  evaluateFocusWriteGate,
  openInProgressRequestIds,
  readActiveSessionTargets,
  type FocusGateVerdict,
} from "../core/focus-gate.js"
import type { MessageRecord } from "../core/model.js"
import {
  checkFocusWorkAgainstLock,
  clearFocusUnloadReason,
  readFocusUnloadReason,
  readTaskFocusLock,
} from "../core/task-focus.js"
import { FOCUS_ADVISED } from "../logging/events.js"
import { resolveTelemetryMode } from "../logging/gate-telemetry.js"
import { getLogger } from "../logging/logger.js"
import { VERSION } from "../version.js"
import type { SessionWarningStore } from "./session-warning-store.js"

export { readActiveSessionTargets } from "../core/focus-gate.js"

/**
 * Adapter glue for the SRQ-RAT-175 write-time focus advisory and atomic `read_request` focus support.
 */

/** Parameters for evaluating the write-time session focus advisory inside `session-contract-tool`. */
export interface SessionFocusGateParams {
  readonly engine: RequestContractEngine
  readonly sessionId: string
  readonly features?: FeaturesConfig
  readonly env?: NodeJS.ProcessEnv
  readonly log?: (line: string) => void
  /** Known caller origin (e.g. IDE name) for structured advisory telemetry. */
  readonly origin?: string
  /** Local work key (`recordId` or `session:<id>`) for structured advisory telemetry. */
  readonly workKey?: string
  /** Optional per-session warning store used to deduplicate advisories per work boundary. */
  readonly warnings?: SessionWarningStore
}

/**
 * Evaluate the write-time focus check, deduplicate advisories per work boundary, and log a
 * structured `rattorney.focus.advised` event when optional focus is missing or stale (SRQ-RAT-175).
 */
export async function evaluateSessionFocusWriteGate(
  params: SessionFocusGateParams,
): Promise<FocusGateVerdict> {
  const enabled = params.features?.requests !== false
  const env = params.env ?? process.env
  const catalog = readAbilityCatalogWithProfiles(env)
  if (!enabled || !catalog) return { allowed: true }

  const governing = await params.engine.governingRecord(params.sessionId)
  const openRequestIds = openInProgressRequestIds(governing)
  if (openRequestIds.length === 0) return { allowed: true }

  const verdict = evaluateFocusWriteGate({
    enabled,
    catalog,
    openRequestIds,
    focus: readFocus(params.sessionId, env),
    taskFocusLock: readTaskFocusLock(params.sessionId, env),
    sessionId: params.sessionId,
    unloadReason: readFocusUnloadReason(params.sessionId, env),
  })
  if (!verdict.advisory) return verdict

  if (params.warnings?.has(params.sessionId, verdict.boundaryKey)) {
    return { allowed: true }
  }
  params.warnings?.mark(params.sessionId, verdict.boundaryKey)

  params.log?.(
    `rattorney: focus advisory session_id=${params.sessionId} kind=${verdict.kind} open=${openRequestIds.join(",")}`,
  )
  try {
    const workKey = params.workKey ?? governing?.id ?? `session:${params.sessionId}`
    getLogger().info("session focus advised", {
      event: FOCUS_ADVISED,
      utc_time: new Date().toISOString(),
      dedup_id: randomUUID(),
      tool_version: VERSION,
      operation: "hook.focus_gate",
      outcome: "allowed",
      reason: "allowed_with_advisory",
      ...(params.origin ? { origin: params.origin } : {}),
      work_key: workKey,
      mode: resolveTelemetryMode(env),
      session_id: params.sessionId,
      kind: verdict.kind,
      open_requests: openRequestIds,
    })
  } catch {
    // Fail-open: logging errors must never break an allowed write or advisory delivery.
  }
  return verdict
}

/** Validated pending focus ready to persist once `recordReading` succeeds. */
export type ValidatedReadingFocus =
  | { readonly ok: true; readonly pending?: Extract<FocusInputResolution, { ok: true }> }
  | { readonly ok: false; readonly message: string }

/**
 * Validate optional `focus` passed on `read_request` / `rattorney request reading` BEFORE saving.
 *
 * Ensures invalid profiles, unknown abilities, or dropped SRQ-RAT-182 mandatory lock abilities
 * refuse atomically without persisting a partial reading or focus.
 */
export function validateReadingFocus(
  sessionId: string,
  focusArg: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ValidatedReadingFocus {
  if (focusArg === undefined) return { ok: true }
  if (typeof focusArg !== "object" || focusArg === null || Array.isArray(focusArg)) {
    return {
      ok: false,
      message: 'Reading rejected: "focus" must be an object with { profile?, abilities?, none? }.',
    }
  }
  const resolved = resolveFocusInput(focusArg, {
    env,
    recorded: readFocus(sessionId, env),
    activeTargets: readActiveSessionTargets(sessionId, env),
  })
  if (!resolved.ok) {
    return { ok: false, message: `Reading rejected: invalid focus — ${resolved.text}` }
  }
  const lockRefusal = checkFocusWorkAgainstLock(sessionId, resolved.abilities, env)
  if (lockRefusal) {
    return { ok: false, message: `Reading rejected: ${lockRefusal}` }
  }
  return { ok: true, pending: resolved }
}

/** Persist a pre-validated reading focus bound to the newly raised request ids. */
export function commitReadingFocus(
  sessionId: string,
  pending: Extract<FocusInputResolution, { ok: true }>,
  raisedIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = () => Date.now(),
): WorkFocus {
  // A task that the reading itself has claimed can bring a focus step: its abilities stay the lower bound.
  const required = readTaskFocusLock(sessionId, env)?.requiredAbilities ?? []
  const focus: WorkFocus = {
    requests: [...raisedIds],
    abilities: [...new Set([...required, ...pending.abilities])],
    setAt: now(),
    toolCalls: 0,
  }
  clearFocusUnloadReason(sessionId, env)
  writeFocus(sessionId, focus, env)
  return focus
}

/**
 * Build the one-line focus reminder appended to a reading answer when requests were raised
 * without setting a focus and no active focus or task-focus lock covers them.
 */
export function readingFocusReminderIfNeeded(
  sessionId: string,
  record: MessageRecord | undefined,
  raisedIds: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!raisedIds || raisedIds.length === 0) return undefined
  const catalog = readAbilityCatalogWithProfiles(env)
  if (!catalog) return undefined
  const verdict = evaluateFocusWriteGate({
    enabled: true,
    catalog,
    openRequestIds: openInProgressRequestIds(record),
    focus: readFocus(sessionId, env),
    taskFocusLock: readTaskFocusLock(sessionId, env),
    sessionId,
  })
  return verdict.advisory ? buildFocusReadingReminder(catalog, sessionId) : undefined
}
