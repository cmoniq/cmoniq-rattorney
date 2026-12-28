import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  readAbilityCatalogWithProfiles,
  readFocus,
  readSessionTargets,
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
  type FocusGateVerdict,
} from "../core/focus-gate.js"
import type { MessageRecord } from "../core/model.js"
import {
  checkFocusWorkAgainstLock,
  clearFocusUnloadReason,
  readFocusUnloadReason,
  readTaskFocusLock,
} from "../core/task-focus.js"
import { FOCUS_REFUSED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"

/**
 * Adapter glue for the SRQ-RAT-175 write-time focus gate and atomic `read_request` focus support.
 */

/** Parameters for evaluating the write-time session focus gate inside `session-contract-tool`. */
export interface SessionFocusGateParams {
  readonly engine: RequestContractEngine
  readonly sessionId: string
  readonly features?: FeaturesConfig
  readonly env?: NodeJS.ProcessEnv
  readonly log?: (line: string) => void
}

/** Evaluate the write-time focus gate and log every refusal as a structured focus failure event. */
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
  if (!verdict.allowed) {
    params.log?.(
      `rattorney: focus gate denied session_id=${params.sessionId} kind=${verdict.kind} open=${openRequestIds.join(",")}`,
    )
    getLogger().warn(FOCUS_REFUSED, {
      session_id: params.sessionId,
      kind: verdict.kind,
      open_requests: openRequestIds,
    })
  }
  return verdict
}

/**
 * Active `target:<id>` project handbooks already loaded for `sessionId` in the harness status file.
 *
 * Used by `focus_work` and `read_request.focus` so declaring craft domains or profiles without
 * repeating `target:<id>` keeps the session's active project handbook instead of dropping it.
 */
export function readActiveSessionTargets(sessionId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const active = new Set<string>(readSessionTargets(sessionId, env))
  const base = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state")
  try {
    const raw = readFileSync(join(base, "opencode", "harness", `${sessionId}.json`), "utf8")
    const parsed = JSON.parse(raw) as { target?: { handbooks?: unknown } }
    const handbooks = parsed.target?.handbooks
    if (Array.isArray(handbooks)) {
      for (const id of handbooks) {
        if (typeof id === "string" && id.trim().length > 0 && id.trim() !== "general") {
          active.add(`target:${id.trim()}`)
        }
      }
    }
  } catch {
    // Ignore absent or unreadable legacy OpenCode status file.
  }
  return [...active]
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
  const focus: WorkFocus = {
    requests: [...raisedIds],
    abilities: [...pending.abilities],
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
  return verdict.allowed ? undefined : buildFocusReadingReminder(catalog, sessionId)
}
