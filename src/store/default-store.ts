/**
 * The store the adapter and the tools of the agentic IDEs talk to.
 *
 * The configuration decides the transport, exactly as it does for the CLI: a workstation that
 * reads the remote server's service over HTTP must not fall back to a local database, because a
 * second store would split the records of the agent's sessions in two.
 */
import { loadConfig } from "../charter/manager.js"
import { createStoreFromConfig } from "./factory.js"
import { MemoryStore } from "./memory.js"
import type { Store } from "./types.js"

/** The store of the machine: the memory store when the environment asks for it. */
export function resolveDefaultStore(): Store {
  if (process.env.RATTORNEY_STORE === "memory") {
    return new MemoryStore()
  }
  return createStoreFromConfig(loadConfig())
}
