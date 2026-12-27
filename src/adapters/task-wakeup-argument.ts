import {
  cloneTaskWakeUp,
  validateTaskWakeCue,
  validateTaskWakeUp,
  type TaskWakeUp,
} from "../core/task-wakeup.js"
import { boolFlag, strFlag } from "../cli/args.js"
import { refusalMessage } from "../logging/refusal-message.js"

/**
 * Shared wake-up trigger schema and argument readers across CLI, MCP, and OpenCode (`SRQ-RAT-196`).
 */

/** Compact JSON schema for `wakeUp` on `create_task`. */
export const WAKE_UP_CREATE_SCHEMA = {
  type: "object",
  description: "after/snoozedUntil YYYY-MM-DD; cue:{paths?,commands?,keywords?,projects?}",
  properties: {
    after: { type: "string" },
    cue: { type: "object" },
    snoozedUntil: { type: "string" },
  },
}

/** Compact JSON schema for `wakeUp` on `update_task` (`null` clears). */
export const WAKE_UP_UPDATE_SCHEMA = {
  type: ["object", "null"],
  description: "null clears.",
  properties: WAKE_UP_CREATE_SCHEMA.properties,
}

/** Outcome of parsing `wakeUp` from tool arguments (MCP / OpenCode). */
export type TaskWakeUpRead =
  | { readonly ok: true; readonly value: TaskWakeUp | null }
  | { readonly ok: false; readonly detail: string }

/** Read and validate a `wakeUp` argument from MCP or OpenCode tool input. */
export function readTaskWakeUpArgument(
  raw: unknown,
  opts: { readonly allowNull?: boolean } = {},
): TaskWakeUpRead | undefined {
  if (raw === undefined) return undefined
  if (raw === null) {
    if (opts.allowNull) return { ok: true, value: null }
    return {
      ok: false,
      detail: 'wakeUp cannot be null on create; pass {"after":"YYYY-MM-DD"} and/or {"cue":{...}}.',
    }
  }
  let candidate: unknown = raw
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw) as unknown
    } catch {
      return {
        ok: false,
        detail: `wakeUp must be a JSON object, but got invalid JSON ${JSON.stringify(raw)}.`,
      }
    }
  }
  const checked = validateTaskWakeUp(candidate)
  return checked.ok ? { ok: true, value: checked.value } : checked
}

/** Outcome of reading CLI `--wake-after`, `--wake-cue`, and `--clear-wake-up` flags. */
export type CliWakeUpFlagRead =
  | { readonly provided: false }
  | { readonly provided: true; readonly ok: true; readonly value: TaskWakeUp | null }
  | { readonly provided: true; readonly ok: false; readonly error: string }

/**
 * Parse CLI wake-up flags (`--wake-after`, `--wake-cue`, optional `--clear-wake-up`).
 *
 * When `existing` is provided (on `task update`), passing only `--wake-after` or only
 * `--wake-cue` preserves the other field of the existing wake-up trigger.
 */
export function readCliWakeUpFlags(
  flags: Record<string, string | boolean>,
  opts: { readonly allowClear?: boolean; readonly existing?: TaskWakeUp } = {},
): CliWakeUpFlagRead {
  const clear = opts.allowClear === true && boolFlag(flags, "clear-wake-up")
  const hasAfter = flags["wake-after"] !== undefined
  const hasCue = flags["wake-cue"] !== undefined
  if (!clear && !hasAfter && !hasCue) return { provided: false }
  if (clear && (hasAfter || hasCue)) {
    return {
      provided: true,
      ok: false,
      error: refusalMessage({
        verdict: "REFUSED: rattorney task update needs one way to change the wake-up trigger.",
        cause: "--wake-after / --wake-cue sets it and --clear-wake-up removes it; pass one or the other.",
      }),
    }
  }
  if (clear) return { provided: true, ok: true, value: null }

  const base: Record<string, unknown> = opts.existing ? { ...cloneTaskWakeUp(opts.existing) } : {}
  if (hasAfter) {
    const after = strFlag(flags, "wake-after")
    if (after === undefined || !after.trim()) {
      return {
        provided: true,
        ok: false,
        error: refusalMessage({
          verdict: "REFUSED: --wake-after needs a YYYY-MM-DD date.",
          cause: 'Pass an ISO calendar date such as `--wake-after 2027-01-02`.',
        }),
      }
    }
    base.after = after.trim()
  }
  if (hasCue) {
    const rawCue = strFlag(flags, "wake-cue")
    if (rawCue === undefined || !rawCue.trim()) {
      return {
        provided: true,
        ok: false,
        error: refusalMessage({
          verdict: "REFUSED: --wake-cue needs a JSON cue object.",
          cause: 'Pass JSON such as `--wake-cue \'{"keywords":["compaction"],"paths":["02_configs/opencode/"]}\'`.',
        }),
      }
    }
    let parsedCue: unknown
    try {
      parsedCue = JSON.parse(rawCue) as unknown
    } catch {
      return {
        provided: true,
        ok: false,
        error: refusalMessage({
          verdict: "REFUSED: --wake-cue is not valid JSON.",
          cause: `Received ${JSON.stringify(rawCue)}.`,
          wayOut: '  --wake-cue \'{"keywords":["compaction"]}\'',
        }),
      }
    }
    const cueCheck = validateTaskWakeCue(parsedCue)
    if (!cueCheck.ok) {
      return {
        provided: true,
        ok: false,
        error: refusalMessage({
          verdict: "REFUSED: --wake-cue is invalid.",
          cause: cueCheck.detail,
        }),
      }
    }
    base.cue = cueCheck.value
  }
  const checked = validateTaskWakeUp(base)
  if (!checked.ok) {
    return {
      provided: true,
      ok: false,
      error: refusalMessage({
        verdict: "REFUSED: the wake-up trigger is invalid.",
        cause: checked.detail,
      }),
    }
  }
  return { provided: true, ok: true, value: checked.value }
}
