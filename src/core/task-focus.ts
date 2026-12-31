import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { abilityCatalogFile, focusStateDir } from "@cmoniq/cmoniq-ide-adapter"
import type { TaskFocusStep } from "./work-model.js"

/**
 * Task focus catalog loading, step-index queries, and session lower-bound lock management
 * (SRQ-RAT-181, SRQ-RAT-182).
 *
 * Validation lives in `task-focus-validation.ts` and capability availability assessment lives in
 * `task-focus-capabilities.ts`; both are re-exported here for callers.
 */

/** The machine ability catalog, including optional named focus profiles. */
export interface AbilityCatalogData {
  readonly abilities: readonly string[]
  readonly focusProfiles: Readonly<Record<string, readonly string[]>>
}

/** Focus state published to rizzstructions on task-focus transitions. */
export interface PublishedFocusState {
  readonly abilities: readonly string[]
  readonly unloaded?: boolean
}

/** Callback that publishes a session's focus state to rizzstructions. */
export type FocusStatePublisher = (
  sessionId: string,
  focus: PublishedFocusState,
) => Promise<void> | void

/** Optional focus dependencies injectable into WorkEngine (primarily for tests). */
export interface WorkEngineFocusOptions {
  /** Override environment used for focus state directory and catalog lookup. */
  readonly env?: NodeJS.ProcessEnv
  /** Override ability catalog reader (defaults to reading `abilities.json`). */
  readonly readCatalog?: () => AbilityCatalogData | undefined
  /** Override publisher to rizzstructions (defaults to posting to the rizzstructions service). */
  readonly publishFocus?: FocusStatePublisher
}

/** The mandatory lower bound held for a session while a focus step is active. */
export interface TaskFocusLock {
  readonly taskId: string
  /** 1-based index of the active focus step. */
  readonly stepIndex: number
  readonly stepLabel: string
  readonly requiredAbilities: readonly string[]
}

export {
  clearFocusUnloadReason,
  focusUnloadFile,
  readFocusUnloadReason,
  writeFocusUnloadReason,
  type FocusUnloadReason,
} from "./focus-unload.js"

export {
  assessTaskCapabilities,
  buildCapabilityReassignmentHint,
  effectiveRecommendedCapabilities,
  effectiveRequiredCapabilities,
  formatCapabilityRef,
  formatMissingCapabilitiesClaimRefusal,
  formatMissingStepSummary,
  formatStepCapabilitiesLabel,
  resolveCapabilityRef,
  type MissingStepCapabilities,
  type ResolvedCapabilityRef,
  type TaskCapabilityAssessment,
} from "./task-focus-capabilities.js"

export {
  taskRequiresFocus,
  validateFocusStepActionEnvelope,
  validateTaskFocusSteps,
  type TaskFocusValidation,
} from "./task-focus-validation.js"

/**
 * Read the machine ability catalog (`abilities.json`), including `focusProfiles` when present.
 *
 * Returns `undefined` when the catalog file is missing or malformed.
 */
export function readAbilityCatalogData(
  env: NodeJS.ProcessEnv = process.env,
): AbilityCatalogData | undefined {
  let raw: string
  try {
    raw = readFileSync(abilityCatalogFile(env), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const record = parsed as { abilities?: unknown; focusProfiles?: unknown }
  if (!Array.isArray(record.abilities)) return undefined
  const abilities = record.abilities.filter((a): a is string => typeof a === "string")
  const focusProfiles: Record<string, readonly string[]> = {}
  if (typeof record.focusProfiles === "object" && record.focusProfiles !== null && !Array.isArray(record.focusProfiles)) {
    for (const [name, list] of Object.entries(record.focusProfiles as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        focusProfiles[name] = list.filter((a): a is string => typeof a === "string")
      }
    }
  }
  return { abilities, focusProfiles }
}

/** 0-based index of the first unfinished focus step (`pending` or `active`), or `-1` if all finished. */
export function firstUnfinishedFocusStepIndex(steps: readonly TaskFocusStep[] | undefined): number {
  if (!steps || steps.length === 0) return -1
  return steps.findIndex((step) => step.status === "pending" || step.status === "active")
}

/** Return unfinished focus steps (`pending` or `active`) with 1-based positions. */
export function unfinishedFocusSteps(
  steps: readonly TaskFocusStep[] | undefined,
): Array<{ index: number; label: string; status: TaskFocusStep["status"] }> {
  if (!steps || steps.length === 0) return []
  return steps
    .map((step, index) => ({ index: index + 1, label: step.label, status: step.status }))
    .filter((step) => step.status === "pending" || step.status === "active")
}

// --- Session lower-bound lock file -------------------------------------------

/** The file that holds the active task-focus lower-bound lock of one session. */
export function taskFocusLockFile(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(focusStateDir(env), `${session}.task-focus-lock.json`)
}

/** Read the active task-focus lower-bound lock of a session, or `undefined` when unlocked. */
export function readTaskFocusLock(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): TaskFocusLock | undefined {
  let raw: string
  try {
    raw = readFileSync(taskFocusLockFile(session, env), "utf8")
  } catch {
    return undefined
  }
  if (!raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<TaskFocusLock>
    if (
      typeof parsed.taskId !== "string" ||
      typeof parsed.stepIndex !== "number" ||
      typeof parsed.stepLabel !== "string" ||
      !Array.isArray(parsed.requiredAbilities)
    ) {
      return undefined
    }
    return {
      taskId: parsed.taskId,
      stepIndex: parsed.stepIndex,
      stepLabel: parsed.stepLabel,
      requiredAbilities: parsed.requiredAbilities.filter((a): a is string => typeof a === "string"),
    }
  } catch {
    return undefined
  }
}

/** Write the mandatory lower-bound lock for a session's active focus step. */
export function writeTaskFocusLock(
  session: string,
  lock: TaskFocusLock,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = taskFocusLockFile(session, env)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`, "utf8")
}

/** Remove the task-focus lower-bound lock of a session. */
export function clearTaskFocusLock(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    rmSync(taskFocusLockFile(session, env), { force: true })
  } catch {
    // Missing or unreadable lock file is already unlocked.
  }
}

/**
 * Check whether a `focus_work` ability list satisfies the active focus step's lower-bound lock.
 *
 * Returns an error message when any mandatory ability of the active focus step is omitted,
 * or `undefined` when allowed.
 */
export function checkFocusWorkAgainstLock(
  session: string,
  abilities: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const lock = readTaskFocusLock(session, env)
  if (!lock) return undefined
  const provided = new Set((abilities ?? []).map((a) => a.trim()).filter(Boolean))
  const omitted = lock.requiredAbilities.filter((req) => !provided.has(req))
  if (omitted.length === 0) return undefined
  return (
    `REFUSED: focus_work cannot drop mandatory abilities of active focus step #${lock.stepIndex} ` +
    `(${lock.stepLabel}) on task ${lock.taskId}. ` +
    `Omitted mandatory abilities: ${omitted.join(", ")}. ` +
    `Pass every required ability of the step: abilities: ${JSON.stringify(lock.requiredAbilities)}.`
  )
}
