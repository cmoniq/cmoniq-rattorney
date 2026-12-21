import type { Store } from "../store/types.js"
import { causeOf, printResult, reportRefusal } from "../logging/output.js"
import { failedRefusal } from "../logging/refusal-message.js"
import { STORE_REFUSED } from "../logging/events.js"

/**
 * The `rattorney store` command group.
 *
 * The group talks to the store itself: it prepares it and it asks how it fares. It lives
 * in a module of its own so that the dispatcher of the command line stays a dispatcher.
 */

export interface StoreCommandDeps {
  /** The store the group talks to. */
  readonly store: Store
}

/** Run the `store` command group. */
export async function runStoreCommand(sub: string | undefined, deps: StoreCommandDeps): Promise<number> {
  if (sub === "init") {
    try {
      await deps.store.init()
    } catch (err) {
      reportRefusal(
        failedRefusal("initializing the store", err instanceof Error ? err.message : String(err)),
        STORE_REFUSED,
        causeOf(err),
      )
      return 1
    }
    printResult("Store initialized (databases and Mango indexes ready).")
    return 0
  }
  if (sub === "health") {
    let health
    try {
      health = await deps.store.health()
    } catch (err) {
      reportRefusal(
        failedRefusal("asking the store for its health", err instanceof Error ? err.message : String(err)),
        STORE_REFUSED,
        causeOf(err),
      )
      return 1
    }
    printResult(JSON.stringify(health, null, 2))
    return health.ok ? 0 : 1
  }
  // Every subcommand of the group is answered above: the level model refuses a word the store
  // group does not know before the dispatch.
  return 2
}
