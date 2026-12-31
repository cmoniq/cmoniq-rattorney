import type { CouchDbClient } from "./couchdb-client.js"

/**
 * The cleanup of the databases of a store - only the ones a test brought.
 *
 * The cleanup lives in a module of its own: it is about the end of a test run, not about
 * the records of the work.
 */

/** The databases of a store - the cleanup names every one of them. */
export interface StoreDatabases {
  requestsDb: string
  approvalsDb: string
  tasksDb: string
  incidentsDb: string
  memoriesDb: string
  workersDb: string
}

/**
 * Drop the databases of a store (only intended for isolated test cleanup).
 *
 * The guard refuses every database whose name does not carry "test": a cleanup that
 * reaches the production databases destroys the records of the running work, and the
 * caller of a cleanup cannot see which databases it names. A refused cleanup leaks a
 * test database - that is the cheap mistake; the other one is not recoverable.
 */
export async function destroyTestDatabases(
  client: CouchDbClient,
  databases: StoreDatabases,
): Promise<void> {
  const production = [
    databases.requestsDb,
    databases.approvalsDb,
    databases.tasksDb,
    databases.incidentsDb,
    databases.memoriesDb,
    databases.workersDb,
  ].filter((db) => !db.toLowerCase().includes("test"))
  if (production.length > 0) {
    throw new Error(
      `Refused to destroy the database(s) ${production.join(", ")}: only a database whose name carries "test" may be destroyed.`,
    )
  }
  await client.request("DELETE", `/${encodeURIComponent(databases.requestsDb)}`)
  await client.request("DELETE", `/${encodeURIComponent(databases.approvalsDb)}`)
  await client.request("DELETE", `/${encodeURIComponent(databases.tasksDb)}`)
  await client.request("DELETE", `/${encodeURIComponent(databases.incidentsDb)}`)
  await client.request("DELETE", `/${encodeURIComponent(databases.memoriesDb)}`)
  await client.request("DELETE", `/${encodeURIComponent(databases.workersDb)}`)
}
