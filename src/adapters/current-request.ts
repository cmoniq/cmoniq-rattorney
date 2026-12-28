import { readAbilityCatalogWithProfiles, readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import { openInProgressRequestIds } from "../core/focus-gate.js"
import { isRequestInProgress, type MessageRecord } from "../core/model.js"
import { normalizeRequestId } from "../core/target-record.js"
import { readTaskFocusLock } from "../core/task-focus.js"

/**
 * The current request of a session (SRQ-RAT-192).
 *
 * A request is current when the focus names it and leaves another open request unnamed: a focus that
 * names every open request says nothing about the one the agent works on.
 */

/** The open requests of a session, of every message, with the words that name them. */
function openRequestsOf(records: readonly MessageRecord[]): { readonly id: string; readonly title: string }[] {
  return records.flatMap((record) =>
    record.requests.filter(isRequestInProgress).map(({ id, reading }) => ({
      id,
      title: reading?.title?.trim() || reading?.["requested-action"]?.trim() || id,
    })),
  )
}

const listRequests = (requests: ReturnType<typeof openRequestsOf>): string =>
  requests.map(({ id, title }) => `${id} (${title})`).join(", ")

/** The ids of the current requests of a session; none when the focus names every open request. */
export function currentRequestIds(
  session: string,
  records: readonly MessageRecord[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const named = readFocus(session, env)?.requests ?? []
  const open = openRequestsOf(records)
  const current = open.filter(({ id }) => named.includes(id))
  return current.length < open.length ? current.map(({ id }) => id) : []
}

/** The open requests that a call names, or the refusal when one of the ids names none. */
export type NamedRequests =
  | { readonly ids: readonly string[]; readonly refusal?: undefined }
  | { readonly ids?: undefined; readonly refusal: string }

/**
 * Resolve the ids of a call to open requests of the session.
 *
 * An id with ISO punctuation in its time part (`11:22:51.300Z`) is read in its hyphenated form, and
 * it counts only when that form is an open request of this session.
 */
export function resolveOpenRequestIds(given: readonly string[], records: readonly MessageRecord[]): NamedRequests {
  const open = openRequestsOf(records)
  const isOpen = (id: string): boolean => open.some((request) => request.id === id)
  const unknown = given.filter((id) => !isOpen(normalizeRequestId(id)))
  if (unknown.length === 0) return { ids: given.map(normalizeRequestId) }
  const refusal = [
    "REFUSED: the focus did not change.",
    `No open request of this session has the id ${unknown.map((id) => `"${id}"`).join(", ")}.`,
    open.length > 0 ? `The open requests: ${listRequests(open)}.` : "The session has no open request: call focus_work without `requests`.",
  ].join(" ")
  return { refusal }
}

/** The question for the current request, while several requests are open and the focus singles none out. */
export async function askForCurrentRequest(
  engine: RequestContractEngine,
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  // Without a catalog nothing offers `focus_work`, so the agent could not answer.
  if (!readAbilityCatalogWithProfiles(env)) return undefined
  const records = await engine.viewSession(session)
  const open = openRequestsOf(records)
  if (open.length < 2 || currentRequestIds(session, records, env).length > 0) return undefined
  // Do not ask to narrow `requests` while the session has no active focus covering open requests:
  // `focus_work` with `requests` alone would be refused, and `buildFocusReadingReminder` already prompts it.
  const focus = readFocus(session, env)
  const openIds = new Set(open.map(({ id }) => id))
  if (!focus || (!readTaskFocusLock(session, env) && !focus.requests.some((id) => openIds.has(id)))) return undefined
  return `Several requests are open. Name the one you work on next: focus_work({ session: "${session}", requests: ["<id>"] }) keeps the abilities of the focus. The open requests: ${listRequests(open)}.`
}

/**
 * Move the focus to the rest of a message once every request it names is validated.
 *
 * Without the move the focus would be stale, and the write gate would refuse the next edit of the
 * same message. A request of another message is other work, so it asks for a focus of its own.
 */
export async function moveFocusAfterValidation(
  engine: RequestContractEngine,
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const focus = readFocus(session, env)
  if (!focus || focus.requests.length === 0) return
  const messages = (await engine.viewSession(session)).filter(({ requests }) =>
    requests.some(({ id }) => focus.requests.includes(id)),
  )
  const rest = messages.flatMap(openInProgressRequestIds)
  if (rest.length === 0 || rest.some((id) => focus.requests.includes(id))) return
  writeFocus(session, { ...focus, requests: rest }, env)
}
