import type { DatabaseSync } from "node:sqlite"

/**
 * The transaction of the snapshot database.
 *
 * The helper lives in a module of its own because two modules write to the same database:
 * the snapshot itself and the migration of the legacy files.
 */

/** Runs `fn` inside a `BEGIN IMMEDIATE` transaction, rolling back on error. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (err) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // Ignore rollback failure when transaction is already inactive.
    }
    throw err
  }
}
