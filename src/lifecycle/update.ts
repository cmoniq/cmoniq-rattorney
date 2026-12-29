/**
 * The update of rattorney on the machine (SRQ-RAT-171).
 *
 * Migrates user/repo configs, refreshes the registry entry and IDE plugin slots, and resyncs
 * skills through rizzler.
 */
import { detectEnabledIdes, installIdePlugin } from "@cmoniq/cmoniq-ide-adapter"
import { repoMigrationEntries, userMigrationEntries, migrateConfigs, type MigrationResult } from "../charter/migrate.js"
import { causeOf } from "../logging/output.js"
import { RATTORNEY_TOOL, registerRattorney } from "../skills/registry-entry.js"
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
  /** What the IDE plugin slot refresh did, in words. */
  readonly ideSlots: string
  /** What the delivery of the skills did, in words. */
  readonly skills: string
}

/**
 * Bring the machine to the current version of rattorney.
 *
 * Migrates configs first so skills and IDE slots reflect the current configuration format.
 */
export function runUpdate(options: UpdateOptions = {}): UpdateResult {
  const env = options.env ?? process.env
  const entries = [...userMigrationEntries(env)]
  if (options.repo !== undefined) {
    entries.push(...repoMigrationEntries(options.repo))
  }
  const migrations = migrateConfigs(entries, true)
  const failed = migrations.filter((migration) => migration.outcome === "failed")
  let ideSlots = "no agentic IDE detected"
  let slotsOk = true
  let skills: string
  try {
    // The entry of rattorney comes before the delivery: the registry is an input of the
    // compilation, and an entry that appears with the delivery would move the hash of the
    // inputs on the next run.
    registerRattorney(env)
    const ides = detectEnabledIdes(env, RATTORNEY_TOOL)
    if (ides.length > 0) {
      const slotResult = installIdePlugin({ env, ides })
      if (slotResult.failures.length > 0) {
        slotsOk = false
        ideSlots = `IDE slot refresh failed: ${slotResult.failures.join("; ")}`
      } else {
        ideSlots = `refreshed IDE plugin slots for ${ides.join(", ")}`
      }
    }
    const report = installSkills(env)
    skills = `the skills of rattorney are installed through rizzler (${report.written.length} file(s) written)`
  } catch (error) {
    skills = `the delivery of the skills refused: ${causeOf(error).message}`
    return { ok: false, migrations, ideSlots, skills }
  }
  return { ok: failed.length === 0 && slotsOk, migrations, ideSlots, skills }
}
