import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { assertNoLegacyToml } from "../charter/config.js"
import { LEGACY_REPO_WORKTREE_FILE, REPO_WORKTREE_FILE } from "../charter/repo-config.js"

/**
 * The configuration of the worktrees of a repository.
 *
 * The file lives in the repository itself (`.rattorney/worktree.json`), so every repository
 * decides on its own what a worktree needs - no path of this machine is named in the code.
 */

/** What a worktree needs: the directories to copy, to link, and the branches that stay isolated. */
export interface WorktreeConfig {
  /** The directories that are copied into a worktree. */
  readonly copyDirs: readonly string[]
  /** The directories that are linked into a worktree as a symlink. */
  readonly linkDirs: readonly string[]
  /** The branches whose worktrees hold no secret and no shared working directory. */
  readonly isolatedBranches: readonly string[]
  /** Command names allowed to run from the primary checkout without tripping the checkout guard. */
  readonly safeCommands: readonly string[]
}

/** The configuration of a repository that names nothing. */
export const EMPTY_WORKTREE_CONFIG: WorktreeConfig = {
  copyDirs: [],
  linkDirs: [],
  isolatedBranches: [],
  safeCommands: [],
}

/** The names of a list of strings, or the empty list when the value is not a list of strings. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string")
}

/**
 * Read the configuration of the worktrees of a repository.
 *
 * A repository that holds no configuration file needs nothing - the empty configuration is
 * the answer. A file that cannot be read is a refusal: the caller names the file and the
 * place it was read from.
 */
export function readWorktreeConfig(repoRoot: string): WorktreeConfig {
  const file = join(repoRoot, REPO_WORKTREE_FILE)
  const legacy = join(repoRoot, LEGACY_REPO_WORKTREE_FILE)
  assertNoLegacyToml(legacy, file)
  if (!existsSync(file)) return EMPTY_WORKTREE_CONFIG
  const table = readJsonConfig(file)
  return {
    copyDirs: stringList(table["copy_dirs"]),
    linkDirs: stringList(table["link_dirs"]),
    isolatedBranches: stringList(table["isolated_branches"]),
    safeCommands: stringList(table["safe_commands"]),
  }
}
