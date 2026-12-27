import { readFocus } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import type { MessageRecord } from "../core/model.js"
import { governingOf } from "../core/target-record.js"
import type { PublishedFocusState } from "../core/task-focus.js"
import {
  fetchRizzstructionsWithTimeout,
  isRizzstructionsPublicationSilent,
  publishingProgram,
  rizzstructionsServiceUrl,
} from "../core/task-focus-publish.js"
import { maybeHydrateDeferredWakeups } from "../core/task-wakeup-publish.js"
import type { Store } from "../store/types.js"
import {
  buildContractState,
  type ContractRequirementFacts,
  type ContractStateSettledItem,
  type ContractStateSnapshot,
} from "./contract-state.js"
import { currentRequestIds } from "./current-request.js"

/** Offline fields published on the contract snapshot when the store is currently degraded. */
function offlineFields(store: Store): { readonly offline?: true; readonly offlineSince?: string } {
  const candidate = store as { degraded?: boolean; offlineSince?: string }
  if (candidate.degraded !== true) return {}
  const since = candidate.offlineSince?.trim()
  return since ? { offline: true, offlineSince: since } : { offline: true }
}

/**
 * The publisher of the contract state to the rizzstructions service.
 *
 * The service is the one that knows what is due for a session; rattorney tells it what the
 * session is. The publisher speaks the HTTP protocol of the service itself: rattorney does
 * not depend on the rizzstructions package, and the published build of rattorney cannot
 * carry a sibling project with it.
 *
 * The publisher never blocks the work it belongs to: a service that cannot be reached is a
 * publication that does not happen, and the client of the service reports the missing
 * instructions itself.
 */

/** The namespace the contract state travels in. */
const CONTRACT_NAMESPACE = "contract"

/** How long the publisher waits for the service before it gives up. */
const DEFAULT_TIMEOUT_MS = 1000

/** What the publisher needs to publish the state of a session. */
export interface ContractPublisherOptions {
  /** The engine: the records of the session and the chain of its requests come from it. */
  readonly engine: RequestContractEngine
  /** The store: the offline mode of the store is a state of the contract. */
  readonly store: Store
  /** The program that owns the sessions (`opencode`, `antigravity`, …). */
  readonly program?: string
  /** The facts about the requirements of the workspace - the caller knows them or not. */
  readonly requirements?: (session: string) => Promise<ContractRequirementFacts | undefined>
  /** The environment that names the service and the program. */
  readonly env?: NodeJS.ProcessEnv
  /** How long the publisher waits for the service. */
  readonly timeoutMs?: number
}

/** What the publisher publishes: the session, and the records the caller already read. */
export interface ContractPublicationInput {
  /** Every record of the session. */
  readonly records?: readonly MessageRecord[]
  /** The record that is open. */
  readonly current?: MessageRecord
  /** The settled items the caller knows precisely (the adapter binds the commit approval). */
  readonly settled?: readonly ContractStateSettledItem[]
  /**
   * The facts about the requirements of the workspace.
   *
   * The caller that knows them passes them with the publication: the hook that sees the
   * requirement searches of the turn knows them, and a publisher that names no facts does
   * not erase the ones it published before.
   */
  readonly requirements?: ContractRequirementFacts
  /** Explicit focus state to publish (e.g. unloaded focus); defaults to reading session focus. */
  readonly focus?: PublishedFocusState
  /** The files the call that has just finished wrote; a publication without a change names none. */
  readonly lastWrite?: PublishedWrite
}

/**
 * The files one call wrote.
 *
 * The paths of the contract are every file of the session in the order of their names. The project
 * that is worked on follows the last change, a second change of a file included, so the
 * publication names that change of its own (SRQ-RIZ-003).
 */
export interface PublishedWrite {
  /** When the call finished, as an ISO time. */
  readonly at: string
  /** The absolute paths, in the order the call wrote them. */
  readonly paths: readonly string[]
}

/** The publisher of the contract state of a session. */
export interface ContractPublisher {
  /**
   * Publish the contract state of a session.
   *
   * The publication is best-effort: a service that is not there costs the phase of the
   * request, nothing more.
   */
  publish(session: string, input?: ContractPublicationInput): Promise<void>
}

/**
 * The publisher of the contract state.
 *
 * Every entry point of rattorney publishes through it: the CLI, the MCP server (and with it
 * the HTTP service) and the OpenCode adapter.
 */
export function createContractPublisher(options: ContractPublisherOptions): ContractPublisher {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const program = options.program ?? publishingProgram(env, options.env === undefined)

  return {
    async publish(session: string, input?: ContractPublicationInput): Promise<void> {
      if (isRizzstructionsPublicationSilent(env)) return
      const url = rizzstructionsServiceUrl(env)
      if (!url) return
      try {
        const value = await buildValue(url, session, input)
        if (!value) return
        await postState(url, program, session, value, timeoutMs)
        await maybeHydrateDeferredWakeups(options.store, env, timeoutMs)
      } catch {
        // The state of the contract is published again with the next change: a publication
        // that fails costs the service the phase of this request, nothing more.
      }
    },
  }

  /**
   * The state of the session, or the failure that stands in for it.
   *
   * A store that cannot be read is a failure of the namespace: the service keeps it as such
   * and tells the agent that the contract is missing. The offline mode is not a failure -
   * it is a state, and the snapshot carries it.
   */
  async function buildValue(
    url: string,
    session: string,
    input?: ContractPublicationInput,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const records = input?.records ?? (await options.engine.viewSession(session))
      // A program prompt leaves the governing message unchanged (SRQ-RAT-177); fall back to the
      // governing record rather than the newest raw record so post-notification writes do not
      // publish an unread notification as the open message.
      const current = input?.current ?? governingOf(records)
      if (!current) {
        if (input?.focus !== undefined) {
          return {
            focus: input.focus,
            ...offlineFields(options.store),
          }
        }
        return undefined
      }
      const requirements = input?.requirements ?? (await options.requirements?.(session))
      const snapshot: ContractStateSnapshot = await buildContractState({
        engine: options.engine,
        records,
        current,
        currentRequestIds: currentRequestIds(session, records, env),
        ...(requirements ? { requirements } : {}),
        ...(input?.settled ? { settled: input.settled } : {}),
      })
      const storedFocus = readFocus(session, env)
      const focus = input?.focus ?? (storedFocus ? { abilities: storedFocus.abilities } : undefined)
      const value: Record<string, unknown> = {
        ...snapshot,
        ...(focus ? { focus } : {}),
        ...(input?.lastWrite ? { lastWrite: input.lastWrite } : {}),
        ...offlineFields(options.store),
      }
      if (!requirements || !focus) {
        // What this publisher does not know stays as the service holds it: a publisher that names
        // no facts about the requirements does not erase them, and an unloaded focus stays
        // unloaded until the session names a new one (SRQ-RAT-182).
        const held = await readHeldContract(url, program, session, timeoutMs)
        if (!requirements && held?.requirements) value.requirements = held.requirements
        if (!focus && held?.focus?.unloaded) value.focus = held.focus
      }
      return value
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }
}

/**
 * Whether the rizzstructions service is active on this machine and publication is enabled.
 *
 * When rizzstructions is active, it delivers contract instructions on its own; standalone
 * rattorney sessions without rizzstructions fall back to a concise 1-line prompt cue.
 */
export function isRizzstructionsActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isRizzstructionsPublicationSilent(env) && rizzstructionsServiceUrl(env) !== undefined
}

/** Concise 1-line UserPromptSubmit cue emitted only in standalone mode without rizzstructions. */
export function standaloneContractCueText(sessionId: string): string {
  return `Request contract active (session ${sessionId}): call read_request before editing (omit prompt; concise fields) and validate_request before finishing (batch via validations[]; omit expected-result unless refining).`
}

/** The contract state the service holds for the session. */
async function readHeldContract(
  url: string,
  program: string,
  session: string,
  timeoutMs: number,
): Promise<{ requirements?: ContractRequirementFacts; focus?: PublishedFocusState } | undefined> {
  const query = new URLSearchParams({ program, session, namespace: CONTRACT_NAMESPACE })
  try {
    const response = await fetchRizzstructionsWithTimeout(`${url}/state?${query.toString()}`, timeoutMs)
    if (!response?.ok) return undefined
    const body = (await response.json()) as {
      value?: { requirements?: ContractRequirementFacts; focus?: PublishedFocusState }
    }
    return body.value
  } catch {
    return undefined
  }
}

/** Publish the state of the session to the service. */
async function postState(
  url: string,
  program: string,
  session: string,
  value: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
  const response = await fetchRizzstructionsWithTimeout(`${url}/state`, timeoutMs, {
    program,
    session,
    namespace: CONTRACT_NAMESPACE,
    value,
  })
  if (!response?.ok) return
}
