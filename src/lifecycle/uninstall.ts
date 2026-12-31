/**
 * The uninstall of rattorney from the machine (SRQ-RAT-173).
 *
 * Removes skills, registry entry, repository hooks, and shared IDE plugin slots (when no other
 * registered tool declares enabled hooks); keeps config and store unless `--purge` is passed.
 */
import { existsSync, rmSync } from "node:fs"
import { cmoniqToolsPath, removeCmoniqToolEntry } from "@cmoniq/cmoniq-config"
import { readRegisteredIdeHooks, uninstallIdePlugin } from "@cmoniq/cmoniq-ide-adapter"
import { charterPath, configPath, loadConfig, localSqlitePathOf } from "../charter/config.js"
import { causeOf } from "../logging/output.js"
import { RATTORNEY_TOOL } from "../skills/registry-entry.js"
import { removeRattorneyHooks } from "./hooks.js"
import { removeSkills } from "./skills.js"
import { clearInstallIdIfLastToolPurged } from "./telemetry.js"

/** What the uninstall needs to know about the machine. */
export interface UninstallOptions {
  /** The environment of the machine. */
  readonly env?: NodeJS.ProcessEnv
  /** The repository the hooks of rattorney belong to. */
  readonly repo?: string
  /** Whether the store and the configuration of the user go as well. */
  readonly purge?: boolean
}

/** The result of the uninstall of rattorney. */
export interface UninstallResult {
  /** Whether every step succeeded. */
  readonly ok: boolean
  /** The skill files and the rizzplays that went away. */
  readonly removed: readonly string[]
  /** Whether the entry of rattorney left the registry of the tools of the machine. */
  readonly registryRemoved: boolean
  /** The hooks that went away. */
  readonly hooksRemoved: readonly string[]
  /** The IDEs whose plugin slot was removed. */
  readonly slotsRemoved: readonly string[]
  /** Other registered tools whose enabled IDE hooks kept shared plugin slots in place. */
  readonly slotsPreservedFor: readonly string[]
  /** What stayed on the machine. */
  readonly kept: readonly string[]
  /** What `--purge` took away. */
  readonly purged: readonly string[]
}

/** Remove shared IDE plugin slots only when no remaining registered tool declares enabled hooks. */
function removeUnusedIdeSlots(env: NodeJS.ProcessEnv): {
  readonly slotsRemoved: readonly string[]
  readonly slotsPreservedFor: readonly string[]
} {
  const remainingTools = [...new Set(readRegisteredIdeHooks({ env }).map((hook) => hook.tool))]
  if (remainingTools.length > 0) {
    return { slotsRemoved: [], slotsPreservedFor: remainingTools }
  }
  const result = uninstallIdePlugin({ env })
  return { slotsRemoved: result.removedIdes, slotsPreservedFor: [] }
}

/**
 * Take rattorney off the machine.
 *
 * Keeps store and user configuration unless `--purge` is given; removes shared IDE plugin slots
 * only when no other registered tool still declares enabled IDE hooks.
 */
export function runUninstall(options: UninstallOptions = {}): UninstallResult {
  const env = options.env ?? process.env
  const repo = options.repo ?? process.cwd()
  const removed: string[] = []
  let registryRemoved = false
  const hooksRemoved: string[] = []
  const kept: string[] = []
  const purged: string[] = []

  try {
    const report = removeSkills(env)
    removed.push(...report.removed)
  } catch (error) {
    throw new Error(`the removal of the skills of rattorney refused: ${causeOf(error).message}`)
  }

  try {
    registryRemoved = removeCmoniqToolEntry(cmoniqToolsPath(env), RATTORNEY_TOOL)
  } catch (error) {
    throw new Error(`the removal of the entry of rattorney refused: ${causeOf(error).message}`)
  }

  const slots = removeUnusedIdeSlots(env)

  try {
    hooksRemoved.push(...removeRattorneyHooks(repo))
  } catch (error) {
    throw new Error(`the removal of the hooks of rattorney refused: ${causeOf(error).message}`)
  }

  const cfg = loadConfig(env)
  const configFile = configPath(env)
  const charterFile = charterPath(env)
  // The local SQLite holds the records of the machine: the request contracts and the commit
  // ledger. The backend decides where the shared work items live, not whether the machine
  // keeps a database of its own, so a machine on the remote server purges it as well.
  const localStore = localSqlitePathOf(cfg, env)
  if (!options.purge) {
    if (existsSync(configFile)) kept.push(configFile)
    if (existsSync(charterFile)) kept.push(charterFile)
    if (localStore !== undefined && existsSync(localStore)) kept.push(localStore)
    return {
      ok: true,
      removed,
      registryRemoved,
      hooksRemoved,
      slotsRemoved: slots.slotsRemoved,
      slotsPreservedFor: slots.slotsPreservedFor,
      kept,
      purged,
    }
  }

  for (const file of [configFile, charterFile, localStore]) {
    if (file === undefined || !existsSync(file)) continue
    rmSync(file)
    purged.push(file)
  }
  clearInstallIdIfLastToolPurged(env)
  return {
    ok: true,
    removed,
    registryRemoved,
    hooksRemoved,
    slotsRemoved: slots.slotsRemoved,
    slotsPreservedFor: slots.slotsPreservedFor,
    kept,
    purged,
  }
}
