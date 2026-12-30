import {
  HANDOFF_HOST_RULE,
  HANDOFF_SUMMARY_RULE,
  type InputViolation,
} from "../core/input-patterns.js"
import {
  HANDOFF_ACTORS,
  validateTaskHandoffInput,
  type TaskHandoff,
  type TaskHandoffInput,
} from "../core/task-handoff.js"
import { boolFlag, strFlag } from "../cli/args.js"
import { refusalMessage } from "../logging/refusal-message.js"

/**
 * Shared structured handoff schema and argument readers across CLI, MCP, OpenCode, and HTTP (`SRQ-RAT-210`).
 */

/** Compact JSON schema for `handoff` on `create_task` and `release_task`. */
export const HANDOFF_CREATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    to: { type: "string", enum: [...HANDOFF_ACTORS] },
    summary: { type: "string", maxLength: HANDOFF_SUMMARY_RULE.maxLength },
    host: {
      type: "string",
      maxLength: HANDOFF_HOST_RULE.maxLength,
      pattern: HANDOFF_HOST_RULE.source,
    },
    after: { type: "string" },
  },
  required: ["to", "summary"],
}

/** Compact JSON schema for `handoff` on `update_task` (`null` clears). */
export const HANDOFF_UPDATE_SCHEMA = {
  type: ["object", "null"],
  additionalProperties: false,
  description: "null clears.",
  properties: HANDOFF_CREATE_SCHEMA.properties,
  required: HANDOFF_CREATE_SCHEMA.required,
}

/** Outcome of parsing `handoff` from MCP, OpenCode, or HTTP arguments. */
export type TaskHandoffRead =
  | { readonly ok: true; readonly value: TaskHandoffInput | null }
  | { readonly ok: false; readonly detail: string; readonly violations?: readonly InputViolation[] }

/** Read and validate a `handoff` argument from MCP, OpenCode, or HTTP tool input. */
export function readTaskHandoffArgument(
  raw: unknown,
  opts: { readonly allowNull?: boolean } = {},
): TaskHandoffRead | undefined {
  if (raw === undefined) return undefined
  if (raw === null) {
    if (opts.allowNull) return { ok: true, value: null }
    return {
      ok: false,
      detail:
        'handoff cannot be null here; pass {"to":"agent|human","summary":"..."} or omit handoff.',
    }
  }
  let candidate: unknown = raw
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw) as unknown
    } catch {
      return {
        ok: false,
        detail: `handoff must be a JSON object, but got invalid JSON ${JSON.stringify(raw)}.`,
      }
    }
  }
  const checked = validateTaskHandoffInput(candidate)
  return checked.ok
    ? { ok: true, value: checked.value }
    : { ok: false, detail: checked.detail, violations: checked.violations }
}

/** Outcome of reading CLI `--handoff-to`, `--handoff-summary`, `--handoff-host`, `--handoff-after`, and `--clear-handoff` flags. */
export type CliHandoffFlagRead =
  | { readonly provided: false }
  | { readonly provided: true; readonly ok: true; readonly value: TaskHandoffInput | null }
  | {
      readonly provided: true
      readonly ok: false
      readonly error: string
      readonly violations?: readonly InputViolation[]
    }

/**
 * Parse CLI structured handoff flags (`--handoff-to`, `--handoff-summary`, `--handoff-host`,
 * `--handoff-after`, and optional `--clear-handoff`).
 *
 * When `existing` is provided (on `task update`), changing a subset of fields preserves the
 * remaining fields of the existing handoff.
 */
export function readCliHandoffFlags(
  flags: Record<string, string | boolean>,
  opts: { readonly allowClear?: boolean; readonly existing?: TaskHandoff } = {},
): CliHandoffFlagRead {
  const clear = opts.allowClear === true && boolFlag(flags, "clear-handoff")
  const hasTo = flags["handoff-to"] !== undefined
  const hasSummary = flags["handoff-summary"] !== undefined
  const hasHost = flags["handoff-host"] !== undefined
  const hasAfter = flags["handoff-after"] !== undefined
  const anySet = hasTo || hasSummary || hasHost || hasAfter

  if (!clear && !anySet) return { provided: false }
  if (clear && anySet) {
    return {
      provided: true,
      ok: false,
      error: refusalMessage({
        verdict: "REFUSED: rattorney task update needs one way to change the structured handoff.",
        cause:
          "--handoff-to / --handoff-summary / --handoff-host / --handoff-after sets it and --clear-handoff removes it; pass one or the other.",
      }),
    }
  }
  if (clear) return { provided: true, ok: true, value: null }

  const base: Record<string, unknown> = opts.existing
    ? {
        to: opts.existing.to,
        summary: opts.existing.summary,
        ...(opts.existing.host !== undefined ? { host: opts.existing.host } : {}),
        ...(opts.existing.after !== undefined ? { after: opts.existing.after } : {}),
      }
    : {}

  if (hasTo) {
    const raw = strFlag(flags, "handoff-to")
    base.to = raw ?? ""
  }
  if (hasSummary) {
    const raw = strFlag(flags, "handoff-summary")
    base.summary = raw ?? ""
  }
  if (hasHost) {
    const raw = strFlag(flags, "handoff-host")
    base.host = raw ?? ""
  }
  if (hasAfter) {
    const raw = strFlag(flags, "handoff-after")
    base.after = raw ?? ""
  }

  const checked = validateTaskHandoffInput(base)
  if (!checked.ok) {
    return {
      provided: true,
      ok: false,
      error: refusalMessage({
        verdict: "REFUSED: the structured handoff is invalid.",
        cause: checked.detail,
        wayOut:
          '  --handoff-to agent|human --handoff-summary "<next step>" [--handoff-host <name>] [--handoff-after <YYYY-MM-DD|ISO-TZ>]',
      }),
      violations: checked.violations,
    }
  }
  return { provided: true, ok: true, value: checked.value }
}
