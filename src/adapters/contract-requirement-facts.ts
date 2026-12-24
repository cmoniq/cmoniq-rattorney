import type { FeaturesConfig } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import type { RequestContractEngine } from "../core/engine.js"
import type { RequirementContextStatus } from "../core/requirement-context.js"
import { findRequirementWorkspace, listRegisteredProjectIds } from "../core/requirement-search.js"
import { requirementSearchesOfTurn } from "./requirement-turn.js"
import type { ContractRequirementContext, ContractRequirementFacts } from "./contract-state.js"

/**
 * The facts about the requirements of the workspace of a session.
 *
 * The service that holds the contract state decides what is due for the session, and the facts
 * about the requirements are part of that: the workspace registers its requirements in Reqcoon,
 * the agent looked at them in this turn or did not, and the claimed task of the session holds a
 * requirement context or does not (SRQ-RIZ-075).
 */
export async function requirementFactsOf(params: {
  sessionId: string
  repoRoot: string
  engine: RequestContractEngine
  features?: FeaturesConfig
  env?: NodeJS.ProcessEnv
}): Promise<ContractRequirementFacts> {
  if (!isReqcoonActive(params.features, params.env)) {
    return { registered: false, searched: false, projects: [] }
  }
  if (!findRequirementWorkspace(params.repoRoot)) {
    return { registered: false, searched: false, projects: [] }
  }
  const searches = requirementSearchesOfTurn(params.sessionId)
  const [claimedTask, claimed] = await Promise.all([
    params.engine.claimedTaskSummary(params.sessionId),
    params.engine.claimedRequirementContext(params.sessionId),
  ])
  return {
    registered: true,
    searched: searches.length > 0,
    projects: listRegisteredProjectIds(params.repoRoot),
    ...(claimedTask ? { claimedTask } : {}),
    ...(claimed ? { context: contextFactsOf(claimed) } : {}),
  }
}

/**
 * The requirement context of the claimed task, as the service reads it.
 *
 * The context names the requirements that govern the task, the concepts of the work and
 * whether the wording of the requirements still is the wording the context was taken from.
 */
function contextFactsOf(status: RequirementContextStatus): ContractRequirementContext {
  return {
    governing: (status.context.governing ?? []).map((entry) => ({
      id: entry.id,
      ...(entry.textHash ? { textHash: entry.textHash } : {}),
    })),
    concepts: [...(status.context.concepts ?? [])],
    fresh: status.checked && status.changed.length === 0,
    changed: [...status.changed],
    source: status.context.source,
  }
}
