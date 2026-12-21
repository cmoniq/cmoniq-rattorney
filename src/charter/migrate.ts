import { existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import { writeJsonConfigAtomic } from "@cmoniq/cmoniq-config"
import { readTomlFile } from "../core/toml-bridge.js"
import {
  charterPath,
  configDir,
  configPath,
  LEGACY_CHARTER_FILE,
  LEGACY_CONFIG_FILE,
} from "./config.js"
import {
  LEGACY_REPO_COMMIT_FORMAT_FILE,
  LEGACY_REPO_WORKTREE_FILE,
  REPO_COMMIT_FORMAT_FILE,
  REPO_WORKTREE_FILE,
} from "./repo-config.js"

/**
 * The migration of the legacy TOML configurations to the JSON configurations.
 *
 * The configurations are JSON and only the CLI writes them. A TOML file that is still there
 * is a configuration the program refuses to read, so the way out of that refusal is this
 * migration: it reads the TOML file once, writes the JSON file, and moves the TOML file
 * aside. The keys keep their names - the migration changes the format, not the meaning.
 */

/** One configuration file that the migration can move from TOML to JSON. */
export interface MigrationEntry {
  /** The TOML file that is read. */
  readonly legacy: string
  /** The JSON file that is written. */
  readonly json: string
  /** What the file configures. */
  readonly what: string
}

/** The outcome of one migrated file. */
export interface MigrationResult extends MigrationEntry {
  /** What the migration did with the file. */
  readonly outcome: "written" | "skipped" | "failed"
  /** The reason of the outcome - the error of a failed migration. */
  readonly detail?: string
}

/** The suffix of the file that the migration moved aside. */
const MOVED_ASIDE_SUFFIX = ".migrated"

/** The configuration files of the user directory that the migration can move. */
export function userMigrationEntries(env: NodeJS.ProcessEnv = process.env): MigrationEntry[] {
  const dir = configDir(env)
  return [
    { legacy: join(dir, LEGACY_CONFIG_FILE), json: configPath(env), what: "the configuration of the user directory" },
    { legacy: join(dir, LEGACY_CHARTER_FILE), json: charterPath(env), what: "the charter of the user directory" },
  ]
}

/** The configuration files of a repository that the migration can move. */
export function repoMigrationEntries(repoRoot: string): MigrationEntry[] {
  return [
    {
      legacy: join(repoRoot, LEGACY_REPO_COMMIT_FORMAT_FILE),
      json: join(repoRoot, REPO_COMMIT_FORMAT_FILE),
      what: "the commit format of the repository",
    },
    {
      legacy: join(repoRoot, LEGACY_REPO_WORKTREE_FILE),
      json: join(repoRoot, REPO_WORKTREE_FILE),
      what: "the worktree configuration of the repository",
    },
  ]
}

/** Read a TOML file of the migration and write it as JSON; the TOML file moves aside. */
function migrateFile(entry: MigrationEntry, apply: boolean): MigrationResult {
  if (!existsSync(entry.legacy)) {
    return { ...entry, outcome: "skipped", detail: "no legacy file" }
  }
  if (existsSync(entry.json)) {
    return { ...entry, outcome: "skipped", detail: "the JSON file exists already" }
  }
  try {
    const document = readTomlFile(entry.legacy)
    if (!apply) {
      return { ...entry, outcome: "skipped", detail: "dry run: the JSON file would be written" }
    }
    writeJsonConfigAtomic(entry.json, document)
    renameSync(entry.legacy, entry.legacy + MOVED_ASIDE_SUFFIX)
    return { ...entry, outcome: "written", detail: `the TOML file moved to ${entry.legacy + MOVED_ASIDE_SUFFIX}` }
  } catch (err) {
    return { ...entry, outcome: "failed", detail: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Move the legacy TOML configurations to their JSON files.
 *
 * Without `apply` nothing is written: the result names the files that the migration would
 * touch, so the caller can see the work before it happens.
 */
export function migrateConfigs(
  entries: readonly MigrationEntry[],
  apply: boolean,
): MigrationResult[] {
  return entries.map((entry) => migrateFile(entry, apply))
}
