import type { DeferredWakeupItem } from "../core/task-wakeup.js"
import {
  DEFERRED_WAKEUP_CONTRIBUTION_ID,
  RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
  RATTORNEY_CONTRIBUTION_OWNER,
  loadBundledContractContributionRefs,
  nextContributionRevision,
  type RattorneyContractContentRefs,
  type RattorneyContributionRequest,
} from "./contract-contributions.js"
import { evaluateDeferredWakeupGuidance } from "./deferred-wakeup-policy.js"
import { writeDeferredWakeupState } from "./deferred-wakeup-state.js"

/** Options controlling session-scoped `rattorney/deferred-wakeup` contribution construction. */
export interface BuildDeferredWakeupContributionOptions {
  readonly program: string
  readonly session: string
  readonly tasks: readonly DeferredWakeupItem[]
  readonly tasksEnabled?: boolean
  readonly activeProjects?: readonly string[]
  readonly paths?: readonly string[]
  readonly command?: string
  readonly prompt?: string
  readonly openRequests?: readonly string[]
  readonly turnKey?: string
  readonly advanceTurn?: boolean
  readonly deliveredRevision?: number
  readonly hasActiveContribution?: boolean
  readonly allowProjectGatedMatch?: boolean
  readonly contentRefs?: RattorneyContractContentRefs
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir?: string
  readonly nowMs?: number
  readonly revision?: number
}

/** Build the session-scoped `rattorney/deferred-wakeup` contribution request when state changes, or `undefined` when silent. */
export function buildDeferredWakeupContributionRequest(
  options: BuildDeferredWakeupContributionOptions,
): RattorneyContributionRequest | undefined {
  const nowMs = options.nowMs ?? Date.now()
  const refs = options.contentRefs ?? loadBundledContractContributionRefs()
  const decision = evaluateDeferredWakeupGuidance({
    program: options.program,
    session: options.session,
    tasks: options.tasks,
    tasksEnabled: options.tasksEnabled,
    activeProjects: options.activeProjects,
    paths: options.paths,
    command: options.command,
    prompt: options.prompt,
    openRequests: options.openRequests,
    turnKey: options.turnKey,
    advanceTurn: options.advanceTurn,
    deliveredRevision: options.deliveredRevision,
    hasActiveContribution: options.hasActiveContribution,
    allowProjectGatedMatch: options.allowProjectGatedMatch,
    nowMs,
    env: options.env,
    stateDir: options.stateDir,
  })
  if (decision.action === "none") {
    writeDeferredWakeupState(options.program, options.session, decision.nextState, options.env, options.stateDir)
    return undefined
  }
  const rev = options.revision ?? nextContributionRevision(nowMs)
  let req: RattorneyContributionRequest | undefined
  if (decision.action === "withdraw") {
    req = {
      program: options.program,
      session: options.session,
      contribute: {
        owner: RATTORNEY_CONTRIBUTION_OWNER,
        id: DEFERRED_WAKEUP_CONTRIBUTION_ID,
        revision: rev,
        contract: RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
        withdraw: true,
      },
    }
  } else if (refs.deferredWakeup) {
    req = {
      program: options.program,
      session: options.session,
      contribute: {
        owner: RATTORNEY_CONTRIBUTION_OWNER,
        id: DEFERRED_WAKEUP_CONTRIBUTION_ID,
        revision: rev,
        contract: RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
        content: refs.deferredWakeup,
        facts: decision.facts as unknown as Readonly<
          Record<string, string | number | boolean | readonly (string | number | boolean)[]>
        >,
        observedAt: new Date(nowMs).toISOString(),
        ...(decision.matchProjects && decision.matchProjects.length > 0
          ? { match: { projects: decision.matchProjects } }
          : {}),
      },
    }
  }
  const nextState =
    req && decision.action === "publish"
      ? {
          ...decision.nextState,
          lastPublishedRevision: rev,
          publishedBatches: [
            ...decision.nextState.publishedBatches.filter((entry) => entry.revision !== rev),
            { revision: rev, taskIds: decision.taskIds, turnKey: decision.turnKey },
          ],
        }
      : decision.nextState
  writeDeferredWakeupState(options.program, options.session, nextState, options.env, options.stateDir)
  return req
}
