/**
 * The update of rattorney on the machine (SRQ-RAT-171).
 *
 * The update is the composition of the steps of the install that an upgrade changes: the
 * configurations of the user move to the current format, and the skills of rattorney are
 * installed through rizzler again. Every step keeps what is already in place, so an update of a
 * machine that is up to date writes nothing.
 */
import { repoMigrationEntries, userMigrationEntries, migrateConfigs, type MigrationResult } from "../charter/migrate.js"
import { causeOf } from "../logging/output.js"
import { registerRattorney } from "../skills/registry-entry.js"
import { installSkills } from "./skills.js"

/** What the update needs to know about the machine. */
export interface UpdateOptions {
  /** The environment of the machine. */
  readonly env?: NodeJS.ProcessEnv
  /** The repository whose configurations move as well. */
  readonly repo?: string
}

/** The result of the update of rattorney. */
export interface UpdateResult {
  /** Whether every step succeeded. */
  readonly ok: boolean
  /** The migrations the update made, in the order they ran. */
  readonly migrations: readonly MigrationResult[]
  /** What the delivery of the skills did, in words. */
  readonly skills: string
}

/**
 * Bring the machine to the current version of rattorney.
 *
 * The configurations move first: the skills are compiled against them, so a skill of the
 * old format would be written over the new one.
 */
export function runUpdate(options: UpdateOptions = {}): UpdateResult {
  const env = options.env ?? process.env
  const entries = [...userMigrationEntries(env)]
  if (options.repo !== undefined) {
    entries.push(...repoMigrationEntries(options.repo))
  }
  const migrations = migrateConfigs(entries, true)
  const failed = migrations.filter((migration) => migration.outcome === "failed")
  let skills: string
  try {
    // The entry of rattorney comes before the delivery: the registry is an input of the
    // compilation, and an entry that appears with the delivery would move the hash of the
    // inputs on the next run.
    registerRattorney(env)
    const report = installSkills(env)
    skills = `the skills of rattorney are installed through rizzler (${report.written.length} file(s) written)`
  } catch (error) {
    skills = `the delivery of the skills refused: ${causeOf(error).message}`
    return { ok: false, migrations, skills }
  }
  return { ok: failed.length === 0, migrations, skills }
}
