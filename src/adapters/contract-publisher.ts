import { readFocus } from "@cmoniq/cmoniq-ide-adapter"
import { loadFeatures } from "../charter/config.js"
import { DEFAULT_FEATURES, type FeaturesConfig } from "../charter/features.js"
import type { RequestContractEngine } from "../core/engine.js"
import type { MessageRecord } from "../core/model.js"
import { governingOf } from "../core/target-record.js"
import type { PublishedFocusState } from "../core/task-focus.js"
import {
  fetchRizzstructionsWithTimeout,
  isRizzstructionsPublicationSilent,
  publishingProgram,
  rizzstructionsServiceInfo,
  rizzstructionsServiceUrl,
} from "../core/task-focus-publish.js"
import { maybeHydrateDeferredWakeups } from "../core/task-wakeup-publish.js"
import {
  OFFLINE_MODE_CONTRIBUTION_REF,
  POST_EDIT_MIRROR_CONTRIBUTION_REF,
  RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
  buildContractContributionRequests,
  buildOfflineModeContributionRequest,
  needsPostEditMirrorStatusCheck,
  type RattorneyContractContentRefs,
} from "../guidance/contract-contributions.js"
import { needsOfflineModeStatusCheck } from "../guidance/offline-mode-policy.js"
import type { Store } from "../store/types.js"
import {
  publishDeferredWakeupForSession,
  readContributionStatusInfo,
  type ContractWakeupSignals,
} from "./contract-wakeup-publish.js"

export type { ContractWakeupSignals } from "./contract-wakeup-publish.js"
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
 * Publisher of contract state and owner-defined contributions to rizzstructions.
 *
 * Speaks loopback HTTP directly (no runtime dependency on rizzstructions) and always fails open.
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
  /** Charter feature switches governing request and task guidance publication (`requests` and `tasks` stay independent). */
  readonly features?: Pick<FeaturesConfig, "requests"> & Partial<Pick<FeaturesConfig, "tasks">>
  /** Optional explicit contribution contract capability override (tests). */
  readonly contributionContract?: number
  /** Optional explicit compiled contribution refs override (tests). */
  readonly contentRefs?: RattorneyContractContentRefs
  /** Optional clock override for deterministic outage-threshold and wake-up evaluation (tests). */
  readonly now?: () => number
  /** Optional sustained-outage threshold override in ms (tests; defaults to 30 000 ms). */
  readonly minOutageMs?: number
  /** Optional explicit directory for per-session deferred-wakeup state persistence (tests). */
  readonly wakeupStateDir?: string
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
  /** Optional deterministic cue signals (prompt, command, read/written paths, turn key) for deferred task wake-ups. */
  readonly wakeupSignals?: ContractWakeupSignals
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
  /**
   * Evaluate and publish `rattorney/deferred-wakeup` for one session event (including read-only
   * tool calls and sessions where `features.requests` is disabled while `features.tasks` is on).
   */
  publishWakeups(session: string, signals?: ContractWakeupSignals): Promise<void>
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

  function resolveRequestsEnabled(): boolean {
    if (options.features !== undefined) return options.features.requests !== false
    try {
      return loadFeatures(env).requests !== false
    } catch {
      return DEFAULT_FEATURES.requests
    }
  }

  function resolveTasksEnabled(): boolean {
    if (options.features?.tasks !== undefined) return options.features.tasks !== false
    try {
      return loadFeatures(env).tasks !== false
    } catch {
      return DEFAULT_FEATURES.tasks
    }
  }

  const publishWakeupsForSession = (
    url: string,
    session: string,
    context: { readonly snapshot?: ContractStateSnapshot; readonly turnKey?: string; readonly signals?: ContractWakeupSignals },
  ): Promise<void> =>
    publishDeferredWakeupForSession({
      url, program, session, store: options.store, tasksEnabled: resolveTasksEnabled(),
      snapshot: context.snapshot, turnKey: context.turnKey, signals: context.signals,
      contentRefs: options.contentRefs, env, wakeupStateDir: options.wakeupStateDir,
      nowMs: options.now?.() ?? Date.now(), timeoutMs,
    })

  return {
    async publish(session: string, input?: ContractPublicationInput): Promise<void> {
      if (isRizzstructionsPublicationSilent(env)) return
      const service = rizzstructionsServiceInfo(env)
      if (!service) return
      const { url } = service
      const contributionContract = options.contributionContract ?? service.contributionContract
      try {
        const built = await buildValue(url, session, input)
        if (!built) {
          if (contributionContract !== undefined && contributionContract >= RATTORNEY_CONTRIBUTION_CONTRACT_VERSION) {
            await publishWakeupsForSession(url, session, { signals: input?.wakeupSignals })
          }
          return
        }
        await postState(url, program, session, built.value, timeoutMs)
        if (contributionContract !== undefined && contributionContract >= RATTORNEY_CONTRIBUTION_CONTRACT_VERSION) {
          if (built.snapshot !== undefined && resolveRequestsEnabled()) {
            const deliveredRevision = needsPostEditMirrorStatusCheck(program, session, env)
              ? await readContributionDeliveredRevision(url, program, session, POST_EDIT_MIRROR_CONTRIBUTION_REF, timeoutMs)
              : undefined
            const requests = buildContractContributionRequests({
              program,
              session,
              snapshot: built.snapshot,
              features: { requests: true },
              env,
              contentRefs: options.contentRefs,
              turnKey: built.turnKey,
              postEditMirrorDeliveredRevision: deliveredRevision,
            })
            for (const req of requests) {
              await fetchRizzstructionsWithTimeout(`${url}/state`, timeoutMs, req as unknown as Record<string, unknown>)
            }
          }
          // Offline-mode guidance is governed by board reachability / offline cache, independent of features.requests & features.tasks.
          const offline = offlineFields(options.store)
          const offlineDeliveredRevision = needsOfflineModeStatusCheck(program, session, env)
            ? await readContributionDeliveredRevision(url, program, session, OFFLINE_MODE_CONTRIBUTION_REF, timeoutMs)
            : undefined
          const offlineReq = buildOfflineModeContributionRequest({
            program,
            session,
            offline: offline.offline === true,
            offlineSince: offline.offlineSince,
            deliveredRevision: offlineDeliveredRevision,
            contentRefs: options.contentRefs,
            env,
            nowMs: options.now?.(),
            minOutageMs: options.minOutageMs,
          })
          if (offlineReq) {
            await fetchRizzstructionsWithTimeout(`${url}/state`, timeoutMs, offlineReq as unknown as Record<string, unknown>)
          }
          const signals = input?.wakeupSignals ?? (input?.lastWrite ? { paths: input.lastWrite.paths } : undefined)
          await publishWakeupsForSession(url, session, { snapshot: built.snapshot, turnKey: built.turnKey, signals })
        } else {
          await maybeHydrateDeferredWakeups(options.store, env, timeoutMs)
        }
      } catch {
        // Best-effort: next state change republishes.
      }
    },

    async publishWakeups(session: string, signals?: ContractWakeupSignals): Promise<void> {
      if (isRizzstructionsPublicationSilent(env)) return
      const service = rizzstructionsServiceInfo(env)
      if (!service) return
      const contributionContract = options.contributionContract ?? service.contributionContract
      if (contributionContract === undefined || contributionContract < RATTORNEY_CONTRIBUTION_CONTRACT_VERSION) {
        await maybeHydrateDeferredWakeups(options.store, env, timeoutMs)
        return
      }
      try {
        const built = resolveRequestsEnabled() ? await buildValue(service.url, session) : undefined
        await publishWakeupsForSession(service.url, session, {
          snapshot: built?.snapshot,
          turnKey: signals?.turnKey ?? built?.turnKey,
          signals,
        })
      } catch {
        // Fail open: wake-up guidance never blocks session events.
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
  ): Promise<{ readonly value: Record<string, unknown>; readonly snapshot?: ContractStateSnapshot; readonly turnKey?: string } | undefined> {
    try {
      const records = input?.records ?? (await options.engine.viewSession(session))
      // A program prompt leaves the governing message unchanged (SRQ-RAT-177); fall back to the
      // governing record rather than the newest raw record so post-notification writes do not
      // publish an unread notification as the open message.
      const current = input?.current ?? governingOf(records)
      if (!current) {
        if (input?.focus !== undefined) {
          return {
            value: {
              focus: input.focus,
              ...offlineFields(options.store),
            },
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
      return { value, snapshot, turnKey: current.id }
    } catch (err) {
      return { value: { error: err instanceof Error ? err.message : String(err) } }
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

/** Read the confirmed `deliveredRevision` of one session contribution from the service (`GET /state`). */
async function readContributionDeliveredRevision(
  url: string,
  program: string,
  session: string,
  canonicalId: string,
  timeoutMs: number,
): Promise<number | undefined> {
  const status = await readContributionStatusInfo(url, program, session, canonicalId, timeoutMs)
  return status?.deliveredRevision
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
