import { readAbilityCatalogWithProfiles, readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import { openInProgressRequestIds } from "../core/focus-gate.js"
import { clearFocusUnloadReason, readTaskFocusLock } from "../core/task-focus.js"

/** The abilities that fit the next request too: a skill belongs to one job and arrives by itself. */
const CARRIED_ABILITY = /^(?:target|domain):/

/**
 * Bind the project handbooks and craft domains of a finished focus to the requests of a new reading
 * (SRQ-RAT-193), and say so.
 *
 * Without this the focus would be stale and the write gate would refuse the first write, although
 * most follow-ups concern the same project. The answer names the focus, so that the agent can
 * change it. `undefined` means that nothing was carried over.
 */
export async function carryFocusToReading(
  engine: RequestContractEngine,
  session: string,
  raisedIds: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!raisedIds?.length || !readAbilityCatalogWithProfiles(env) || readTaskFocusLock(session, env)) return undefined
  const focus = readFocus(session, env)
  const abilities = focus?.abilities.filter((ability) => CARRIED_ABILITY.test(ability)) ?? []
  if (!focus?.requests.length || abilities.length === 0) return undefined
  const open = (await engine.viewSession(session)).flatMap(openInProgressRequestIds)
  if (focus.requests.some((id) => open.includes(id))) return undefined
  clearFocusUnloadReason(session, env)
  writeFocus(session, { requests: [...raisedIds], abilities, setAt: Date.now(), toolCalls: 0 }, env)
  return `The focus stays: ${abilities.join(", ")}. If this is other work, call focus_work.`
}
