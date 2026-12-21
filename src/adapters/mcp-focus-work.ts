import {
  FOCUS_WORK_ARGUMENT_SCHEMA,
  FOCUS_WORK_DESCRIPTION,
  FOCUS_WORK_TOOL_NAME,
  runFocusWork,
  type FocusWorkOptions,
  type FocusWorkOutcome,
} from "@cmoniq/cmoniq-ide-adapter"
import { checkFocusWorkAgainstLock } from "../core/task-focus.js"
import { textResult } from "./mcp-results.js"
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
 * Run `focus_work` while enforcing any active task focus step's mandatory lower bound (SRQ-RAT-182).
 *
 * Adding abilities on top of the active step's resolved abilities is allowed; omitting any
 * mandatory ability of the active focus step is refused before the session focus is modified.
 */
export function runLockedFocusWork(
  args: Record<string, unknown>,
  options: FocusWorkOptions,
): FocusWorkOutcome {
  const abilities = Array.isArray(args.abilities)
    ? args.abilities.filter((a): a is string => typeof a === "string" && a.trim() !== "")
    : undefined
  if (abilities && abilities.length > 0) {
    const lockRefusal = checkFocusWorkAgainstLock(options.session, abilities, options.env)
    if (lockRefusal) {
      return { ok: false, text: lockRefusal }
    }
  }
  return runFocusWork({ abilities: args.abilities, requests: args.requests }, options)
}

/**
 * Name the abilities the work of the session needs.
 *
 * The names are checked against the catalog of the machine: a name that does not exist is
 * refused, and the answer names the abilities that do exist. While a task focus step is active
 * in the session, omitting any mandatory ability of that step is refused.
 */
export async function runFocusWorkTool(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const session = await resolveSession(args, deps)
  const outcome = runLockedFocusWork(args, { session, env: process.env })
  if (outcome.ok) {
    // The focus travels with the contract: the host that delivers the rizz reads it there.
    await publishContractState(session, deps)
  }
  return textResult(outcome.text)
}
