/**
 * The uninstall of rattorney from the machine (SRQ-RAT-173).
 *
 * The uninstall is the reverse of the install: the skills of rattorney go away through rizzler,
 * the entry of rattorney leaves the registry of the tools of the machine, and the hooks that
 * rattorney installed are taken away.
 *
 * The store of the machine and the configuration of the user stay: the records of the work are
 * the developer's, not the tool's. `--purge` names them, and then they go as well.
 */
import { existsSync, rmSync } from "node:fs"
import { cmoniqToolsPath, removeCmoniqToolEntry } from "@cmoniq/cmoniq-config"
import { charterPath, configPath, defaultSqlitePath, loadConfig } from "../charter/config.js"
import { causeOf } from "../logging/output.js"
import { RATTORNEY_TOOL } from "../skills/registry-entry.js"
import { removeRattorneyHooks } from "./hooks.js"
import { removeSkills } from "./skills.js"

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
  /** What stayed on the machine. */
  readonly kept: readonly string[]
  /** What `--purge` took away. */
  readonly purged: readonly string[]
}

/**
 * Take rattorney off the machine.
 *
 * The store of the machine and the configuration of the user stay unless the caller names them
 * with `--purge`; a store that lives on another machine cannot be taken away from here, and the
 * answer says so.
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

  try {
    hooksRemoved.push(...removeRattorneyHooks(repo))
  } catch (error) {
    throw new Error(`the removal of the hooks of rattorney refused: ${causeOf(error).message}`)
  }

  const cfg = loadConfig(env)
  const configFile = configPath(env)
  const charterFile = charterPath(env)
  const localStore = cfg.store.backend === "local" ? (cfg.store.local_path ?? defaultSqlitePath(env)) : undefined
  if (!options.purge) {
    if (existsSync(configFile)) kept.push(configFile)
    if (existsSync(charterFile)) kept.push(charterFile)
    if (localStore !== undefined && existsSync(localStore)) kept.push(localStore)
    return { ok: true, removed, registryRemoved, hooksRemoved, kept, purged }
  }

  for (const file of [configFile, charterFile, localStore]) {
    if (file === undefined || !existsSync(file)) continue
    rmSync(file)
    purged.push(file)
  }
  return { ok: true, removed, registryRemoved, hooksRemoved, kept, purged }
}
