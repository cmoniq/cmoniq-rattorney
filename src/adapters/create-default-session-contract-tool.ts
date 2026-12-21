/**
 * Default wiring for the IDE-agnostic rattorney session contract tool.
 *
 * Connects `createSessionContractTool` to the machine's default store, charter features,
 * and per-IDE rizzstructions contract-state publisher.
 */

import type { AgenticIde, Tool } from "@cmoniq/cmoniq-ide-adapter"
import { loadFeatures } from "../charter/config.js"
import { DEFAULT_FEATURES } from "../charter/features.js"
import { RequestContractEngine } from "../core/engine.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { WorkEngine } from "../core/work-engine.js"
import { CachedRemoteStore } from "../store/cached-remote.js"
import { resolveDefaultStore } from "../store/default-store.js"
import { createContractPublisher } from "./contract-publisher.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import { createSessionContractTool } from "./session-contract-tool.js"

/** Build the session contract tool wired to the machine's default store and rizzstructions publisher. */
export function createDefaultSessionContractTool(): Tool {
  let features = DEFAULT_FEATURES
  try {
    features = loadFeatures()
  } catch {
    // Fail open when configuration cannot be read.
  }
  const store = resolveDefaultStore()
  const engine = new RequestContractEngine(
    store,
    new WorkEngine(store),
    features.reqcoonLookup ? requirementProjectsFor(process.cwd()) : undefined,
    features.reqcoonLookup ? createRequirementLookup({ root: process.cwd() }) : undefined,
  )
  const publishers = new Map<AgenticIde, ReturnType<typeof createContractPublisher>>()
  return createSessionContractTool({
    engine,
    store,
    enabled: features.requests,
    features,
    migrateSessionRecords: (fromDir, toDir, sessionId) => {
      if (store instanceof CachedRemoteStore) store.migrateSessionOutbox(fromDir, toDir, sessionId)
    },
    publishContract: async (ide, sessionId, input) => {
      let pub = publishers.get(ide)
      if (!pub) {
        pub = createContractPublisher({ engine, store, program: ide })
        publishers.set(ide, pub)
      }
      await pub.publish(sessionId, input)
    },
  })
}
