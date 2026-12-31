/**
 * Default wiring for the IDE-agnostic rattorney session contract tool.
 *
 * Connects `createSessionContractTool` to the machine's default store, charter features,
 * and per-IDE rizzstructions contract-state publisher.
 */

import type { AgenticIde, Tool } from "@cmoniq/cmoniq-ide-adapter"
import { loadFeatures } from "../charter/config.js"
import { DEFAULT_FEATURES } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { RequestContractEngine } from "../core/engine.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { WorkEngine } from "../core/work-engine.js"
import { resolveDefaultStore } from "../store/default-store.js"
import { createContractPublisher, isRizzstructionsActive } from "./contract-publisher.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import { createSessionContractTool } from "./session-contract-tool.js"
import { defaultSessionActivityDir } from "../worktree/session-activity.js"
import { defaultSessionWarningStateDir } from "./session-warning-store.js"

/** Build the session contract tool wired to the machine's default store and rizzstructions publisher. */
export function createDefaultSessionContractTool(): Tool {
  let features = DEFAULT_FEATURES
  try {
    features = loadFeatures()
  } catch {
    // Fail open when configuration cannot be read.
  }
  const store = resolveDefaultStore()
  const reqcoonActive = isReqcoonActive(features)
  const engine = new RequestContractEngine(
    store,
    new WorkEngine(store),
    reqcoonActive ? requirementProjectsFor(process.cwd()) : undefined,
    reqcoonActive ? createRequirementLookup({ root: process.cwd() }) : undefined,
  )
  const publishers = new Map<AgenticIde, ReturnType<typeof createContractPublisher>>()
  const publisherFor = (ide: AgenticIde) => {
    let pub = publishers.get(ide)
    if (!pub) {
      pub = createContractPublisher({ engine, store, program: ide, features })
      publishers.set(ide, pub)
    }
    return pub
  }
  return createSessionContractTool({
    engine,
    store,
    enabled: features.requests,
    features,
    warningStateDir: defaultSessionWarningStateDir(),
    activityStateDir: defaultSessionActivityDir(),
    standaloneContractCue: () => !isRizzstructionsActive(),
    publishContract: async (ide, sessionId, input) => {
      await publisherFor(ide).publish(sessionId, input)
    },
    publishWakeups: async (ide, sessionId, signals) => {
      await publisherFor(ide).publishWakeups(sessionId, signals)
    },
  })
}
