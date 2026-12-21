import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The list of the ignored files that a worktree needs.
 *
 * The list lives in the repository (`.worktreeinclude`), one path per line: a comment line
 * starts with `#`, an empty line says nothing.
 */

/** The file inside the repository that names the ignored files a worktree needs. */
export const WORKTREE_INCLUDE_FILE = ".worktreeinclude"

/**
 * The paths that the include file of a repository names.
 *
 * A repository that holds no include file needs nothing - the empty list is the answer.
 */
export function readIncludeEntries(repoRoot: string): string[] {
  const file = join(repoRoot, WORKTREE_INCLUDE_FILE)
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
}
