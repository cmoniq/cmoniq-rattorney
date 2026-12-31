import { REQUEST_OPEN, REQUEST_UNCONFIRMED } from "../core/states.js"
import type { CouchDbClient } from "./couchdb-client.js"
import { AUDIT_PLANS_CHAIN, type StoreHealth } from "./types.js"

/** Partial index selector matching only messages with at least one open/unconfirmed request. */
export const OPEN_REQUEST_SELECTOR: Record<string, unknown> = {
  type: "message",
  requests: { $elemMatch: { state: { $in: [REQUEST_OPEN, REQUEST_UNCONFIRMED] } } },
}

/** Partial index selector matching only tasks carrying a non-empty claim session id. */
export const CLAIMED_TASK_SELECTOR: Record<string, unknown> = {
  type: "task",
  "claim.sessionId": { $gt: "" },
}

/**
 * Build a CouchDB Mango clause that excludes `excludeChains` while keeping unchained tasks.
 *
 * CouchDB Mango normalizes `{ $not: { chain: "x" } }` to `{ chain: { $ne: "x" } }`, which
 * requires the `chain` field to exist and silently drops documents without `chain`. Combining
 * `{ chain: { $exists: false } }` with `$ne` / `$nin` under `$or` keeps unchained tasks (and
 * explicit `chain: null`) alongside tasks in non-excluded chains.
 */
export function buildExcludeChainsMangoClause(excludeChains: readonly string[]): Record<string, unknown> {
  return {
    $or: [
      { chain: { $exists: false } },
      excludeChains.length === 1
        ? { chain: { $ne: excludeChains[0] } }
        : { chain: { $nin: [...excludeChains] } },
    ],
  }
}

/** Partial index selector matching tasks outside the high-volume `audit-plans` chain (unchained tasks included). */
export const NON_AUDIT_TASK_SELECTOR: Record<string, unknown> = {
  type: "task",
  ...buildExcludeChainsMangoClause([AUDIT_PLANS_CHAIN]),
}

/** Database names managed by `CouchDBStore`. */
export interface CouchDatabaseNames {
  readonly requestsDb: string
  readonly approvalsDb: string
  readonly tasksDb: string
  readonly incidentsDb: string
  readonly memoriesDb: string
  readonly workersDb: string
}

/** Ensure all five CouchDB databases and their Mango indexes exist idempotently. */
export async function ensureCouchDatabasesAndIndexes(
  client: CouchDbClient,
  dbs: CouchDatabaseNames,
): Promise<void> {
  await client.ensureDatabase(dbs.requestsDb)
  await client.ensureDatabase(dbs.approvalsDb)
  await client.ensureDatabase(dbs.tasksDb)
  await client.ensureDatabase(dbs.incidentsDb)
  await client.ensureDatabase(dbs.memoriesDb)
  await client.ensureDatabase(dbs.workersDb)

  await client.ensureIndex(dbs.requestsDb, "idx-session-stamp", ["type", "session", "stamp"])
  await client.ensureIndex(dbs.requestsDb, "idx-session", ["type", "session"])
  await client.ensureIndex(dbs.requestsDb, "idx-state", ["type", "state"])
  await client.ensureIndex(dbs.requestsDb, "idx-repo", ["type", "repo"])
  await client.ensureIndex(dbs.requestsDb, "idx-repo-common", ["type", "repoCommon"])
  await client.ensureIndex(dbs.requestsDb, "idx-open-requests", ["type", "stamp"], OPEN_REQUEST_SELECTOR)
  await client.ensureIndex(dbs.approvalsDb, "idx-type-repo", ["type", "repo"])
  await client.ensureIndex(dbs.approvalsDb, "idx-type-repo-tree", ["type", "repo", "tree"])
  await client.ensureIndex(dbs.approvalsDb, "idx-type-tree", ["type", "tree"])
  await client.ensureIndex(dbs.tasksDb, "idx-project", ["type", "project"])
  await client.ensureIndex(dbs.tasksDb, "idx-project-status", ["type", "project", "status"])
  await client.ensureIndex(dbs.tasksDb, "idx-project-chain", ["type", "project", "chain"])
  await client.ensureIndex(dbs.tasksDb, "idx-chain", ["type", "chain"])
  await client.ensureIndex(dbs.tasksDb, "idx-chain-status", ["type", "chain", "status"])
  await client.ensureIndex(dbs.tasksDb, "idx-status", ["type", "status"])
  await client.ensureIndex(dbs.tasksDb, "idx-claim-session", ["type", "claim.sessionId"])
  await client.ensureIndex(dbs.tasksDb, "idx-claimed-status", ["type", "status"], CLAIMED_TASK_SELECTOR)
  await client.ensureIndex(dbs.tasksDb, "idx-non-audit-status-v2", ["type", "status"], NON_AUDIT_TASK_SELECTOR)
  await client.ensureIndex(dbs.tasksDb, "idx-non-audit-project-v2", ["type", "project"], NON_AUDIT_TASK_SELECTOR)
  await client.ensureIndex(dbs.tasksDb, "idx-tags", ["type", "tags"])
  await client.ensureIndex(dbs.incidentsDb, "idx-project", ["type", "project"])
  await client.ensureIndex(dbs.incidentsDb, "idx-status", ["type", "status"])
  await client.ensureIndex(dbs.incidentsDb, "idx-tags", ["type", "tags"])
  await client.ensureIndex(dbs.memoriesDb, "idx-date", ["type", "date"])
  await client.ensureIndex(dbs.memoriesDb, "idx-tags", ["type", "tags"])
  await client.ensureIndex(dbs.workersDb, "idx-type-worker", ["type"])
}

/** Check CouchDB server reachability and presence of all five databases. */
export async function checkCouchDatabasesHealth(
  client: CouchDbClient,
  url: string,
  dbs: CouchDatabaseNames,
): Promise<StoreHealth> {
  try {
    const root = await client.request("GET", "/")
    if (root.status !== 200) {
      return { ok: false, backend: "couchdb", endpoint: url, detail: `HTTP ${root.status}` }
    }
    const [reqDb, appDb, taskDb, incidentDb, memoriesDb] = await Promise.all([
      client.request("GET", `/${encodeURIComponent(dbs.requestsDb)}`),
      client.request("GET", `/${encodeURIComponent(dbs.approvalsDb)}`),
      client.request("GET", `/${encodeURIComponent(dbs.tasksDb)}`),
      client.request("GET", `/${encodeURIComponent(dbs.incidentsDb)}`),
      client.request("GET", `/${encodeURIComponent(dbs.memoriesDb)}`),
    ])
    const ready =
      reqDb.status === 200 &&
      appDb.status === 200 &&
      taskDb.status === 200 &&
      incidentDb.status === 200 &&
      memoriesDb.status === 200
    return {
      ok: ready,
      backend: "couchdb",
      endpoint: url,
      detail: ready
        ? `couchdb ${String(root.data.version ?? "")} (dbs ready)`
        : `databases missing (run "rattorney store init"): requests=${reqDb.status} approvals=${appDb.status} tasks=${taskDb.status} incidents=${incidentDb.status} memories=${memoriesDb.status}`,
    }
  } catch (err) {
    return {
      ok: false,
      backend: "couchdb",
      endpoint: url,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}
