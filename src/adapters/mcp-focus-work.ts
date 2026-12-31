import { existsSync } from "node:fs"
import { join } from "node:path"
import { cmoniqToolsPath, readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import {
  FOCUS_WORK_ARGUMENT_SCHEMA,
  FOCUS_WORK_DESCRIPTION,
  FOCUS_WORK_TOOL_NAME,
  focusWorkDescription,
  focusWorkOwner,
  readFocus,
  resolveAbilityCatalog,
  resolveFocusInput,
  writeFocus,
  type FocusWorkOptions,
  type FocusWorkOutcome,
  type WorkFocus,
} from "@cmoniq/cmoniq-ide-adapter"
import { openInProgressRequestIds } from "../core/focus-gate.js"
import { resolveOpenRequestIds } from "./current-request.js"
import { checkFocusWorkAgainstLock, clearFocusUnloadReason } from "../core/task-focus.js"
import { readActiveSessionTargets } from "./session-focus-gate.js"
import { FOCUS_REFUSED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { reportRepairedRequestId } from "../logging/repaired-request-id.js"
import { refusalResult, textResult } from "./mcp-results.js"
import { publishContractState, resolveSession, SESSION_PROPERTY } from "./mcp-session.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

/**
 * The tool that names what the work of a session needs.
 *
 * The host that carries the tool owns the focus of the session: the focus is written in the store
 * of the module, and the contract state travels with it, so that the host that delivers the rizz
 * of the session knows what the session is about.
 */
export const FOCUS_WORK_TOOL = {
  name: FOCUS_WORK_TOOL_NAME,
  description: FOCUS_WORK_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      ...FOCUS_WORK_ARGUMENT_SCHEMA.properties,
    },
    required: [...FOCUS_WORK_ARGUMENT_SCHEMA.required],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
}

/**
 * Whether rizzstructions is configured in `env` and may publish an ability catalog after MCP boot.
 *
 * Inspects strictly paths rooted in `env` (`RIZZSTRUCTIONS_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME`)
 * so isolated standalone environments without rizzstructions keep `focus_work` hidden while cold
 * sessions with rizzstructions installed expose `focus_work` before the first `UserPromptSubmit`
 * writes `ability-catalog.json`.
 */
function isRizzstructionsConfigured(env: NodeJS.ProcessEnv): boolean {
  if (env.RATTORNEY_CONTRACT_PUBLISH?.trim().toLowerCase() === "off") return false
  const toolsPath = cmoniqToolsPath(env)
  if (existsSync(toolsPath)) {
    try {
      const registry = readCmoniqToolsRegistry(toolsPath)
      if (registry.enabled !== false) {
        const entry = registry.tools.rizzstructions
        if (entry && entry.enabled !== false) return true
      }
    } catch {
      // Ignore unreadable tools registry and fall through to targets.json check.
    }
  }
  const configBase = env.XDG_CONFIG_HOME?.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : env.HOME?.trim()
      ? join(env.HOME.trim(), ".config")
      : undefined
  const rizzConfigDir =
    env.RIZZSTRUCTIONS_CONFIG_DIR?.trim() ||
    (configBase ? join(configBase, "rizzstructions") : undefined)
  return Boolean(rizzConfigDir && existsSync(join(rizzConfigDir, "targets.json")))
}

/** Whether `focus_work` and `read_request.focus` should be exposed by the MCP server for `env` (SRQ-AIA-014). */
export function focusWorkToolAvailable(env?: NodeJS.ProcessEnv): boolean {
  const effectiveEnv = env ?? process.env
  const toolsPath = cmoniqToolsPath(effectiveEnv)
  if (existsSync(toolsPath) && focusWorkOwner(effectiveEnv) !== "rattorney") {
    return false
  }
  return resolveAbilityCatalog({ env: effectiveEnv }) !== undefined || isRizzstructionsConfigured(effectiveEnv)
}

/** Whether named focus profiles should be advertised in MCP tool schemas for `env`. */
export function focusProfilesAvailable(env?: NodeJS.ProcessEnv): boolean {
  const catalog = resolveAbilityCatalog({ env: env ?? process.env })
  // Keep `profile` available during cold start before `ability-catalog.json` is written.
  if (!catalog) return true
  return Object.keys(catalog.focusProfiles).length > 0
}

/** Build the `focus_work` tool descriptor with the dynamic description and schema for an environment. */
export function focusWorkToolForEnv(env?: NodeJS.ProcessEnv) {
  const base = {
    ...FOCUS_WORK_TOOL,
    description: focusWorkDescription(env),
  }
  if (focusProfilesAvailable(env)) return base
  const { profile: _omit, ...restProperties } = base.inputSchema.properties
  return {
    ...base,
    inputSchema: {
      ...base.inputSchema,
      properties: restProperties,
    },
  }
}

/** Prune the `focus` property (or its `profile` field when empty) on a cloned `read_request` schema. */
export function pruneReadRequestFocusSchema(
  focusSchema: Record<string, unknown> | undefined,
  env?: NodeJS.ProcessEnv,
): void {
  if (!focusSchema || focusProfilesAvailable(env)) return
  const props = focusSchema.properties as Record<string, unknown> | undefined
  if (props) delete props.profile
  focusSchema.description =
    "Optional session focus applied atomically with raised requests (abilities or none: true for trivial edits). If you already know which project you will change, name it as `target:<name>`."
}

/**
 * Run `focus_work` while enforcing any active task focus step's mandatory lower bound (SRQ-RAT-182).
 *
 * Supports `profile`, `abilities`, `profile + abilities`, or explicit `none: true`. Adding
 * abilities on top of the active step's resolved abilities is allowed; omitting any mandatory
 * ability of the active focus step (including via `none: true`) is refused before changing state.
 */
export function runLockedFocusWork(
  args: Record<string, unknown>,
  options: FocusWorkOptions,
  openRequestIds: readonly string[] = [],
): FocusWorkOutcome {
  const resolved = resolveFocusInput(args, {
    ...options,
    recorded: readFocus(options.session, options.env),
    activeTargets: options.activeTargets ?? readActiveSessionTargets(options.session, options.env),
  })
  if (!resolved.ok) return { ok: false, text: resolved.text }

  const lockRefusal = checkFocusWorkAgainstLock(options.session, resolved.abilities, options.env)
  if (lockRefusal) {
    return { ok: false, text: lockRefusal }
  }

  const focus: WorkFocus = {
    requests: resolved.requests.length > 0 ? [...resolved.requests] : [...openRequestIds],
    abilities: [...resolved.abilities],
    setAt: options.now?.() ?? Date.now(),
    toolCalls: 0,
  }
  clearFocusUnloadReason(options.session, options.env)
  writeFocus(options.session, focus, options.env)
  return {
    ok: true,
    text: resolved.isNone
      ? "The focus of the session is now: none (no optional craft domains or skills)."
      : `The focus of the session is now: ${focus.abilities.join(", ")}.`,
    focus,
  }
}

/** Log a refused `focus_work` call and answer it with a text that names the refusal first. */
function refuseFocusWork(session: string, kind: string, text: string): JsonRpcResponse["result"] {
  getLogger().warn("focus_work refused", { event: FOCUS_REFUSED, session_id: session, kind })
  return refusalResult(text.startsWith("REFUSED:") ? text : `REFUSED: the focus did not change. ${text}`)
}

/**
 * Name the abilities the work of the session needs.
 *
 * Auto-binds open in-progress request ids when `requests` is omitted so the focus stays scoped to
 * the active work boundary (SRQ-RAT-175), validates against the catalog and any active task-focus
 * lower-bound lock (SRQ-RAT-182), and publishes the updated focus to rizzstructions.
 */
export async function runFocusWorkTool(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const session = await resolveSession(args, deps)
  const env = deps.env ?? process.env
  const explicitRequests = Array.isArray(args.requests)
    ? args.requests.filter((r): r is string => typeof r === "string" && r.trim() !== "")
    : []
  let focusArgs = args
  let openRequestIds: readonly string[] = []
  try {
    if (explicitRequests.length > 0) {
      const named = resolveOpenRequestIds(explicitRequests, await deps.engine.viewSession(session))
      if (named.refusal !== undefined) return refuseFocusWork(session, "unknown-request", named.refusal)
      explicitRequests.forEach((given, index) => reportRepairedRequestId(session, FOCUS_WORK_TOOL_NAME, given, named.ids[index]!))
      focusArgs = { ...args, requests: named.ids }
    } else {
      openRequestIds = openInProgressRequestIds(await deps.engine.governingRecord(session))
    }
  } catch {
    // Store unreachable: record the focus as the call names it rather than failing focus_work.
  }
  const outcome = runLockedFocusWork(focusArgs, { session, env }, openRequestIds)
  if (!outcome.ok) return refuseFocusWork(session, "invalid-focus", outcome.text)
  // The focus travels with the contract: the host that delivers the rizz reads it there.
  await publishContractState(session, deps)
  return textResult(outcome.text)
}
