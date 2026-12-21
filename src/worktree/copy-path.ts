import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname } from "node:path"

/**
 * The copy of a path into a worktree.
 *
 * A worktree never overwrites a file it already holds: the copy of the primary checkout is
 * the start of the work, not a replacement of it. A directory is copied into a partial
 * directory that is renamed afterwards, so a half-copied directory never appears under its
 * own name.
 */

/** The suffix of the directory that holds a copy until it is complete. */
const PARTIAL_SUFFIX = ".bootstrap-partial"

/**
 * Copy a path into a worktree.
 *
 * The answer is `true` when the path was copied and `false` when the worktree already held it.
 */
export function copyPath(source: string, destination: string): boolean {
  if (!existsSync(source)) return false
  if (existsSync(destination)) return false
  mkdirSync(dirname(destination), { recursive: true })
  if (statSync(source).isDirectory()) return copyDirectory(source, destination)
  cpSync(source, destination)
  return true
}

/**
 * Copy a directory into a worktree, atomically.
 *
 * The copy lands in a partial directory that is renamed onto the destination afterwards. A
 * destination that appears while the copy runs wins: the partial directory is removed and the
 * answer is `false`.
 */
function copyDirectory(source: string, destination: string): boolean {
  const partial = `${destination}${PARTIAL_SUFFIX}`
  rmSync(partial, { recursive: true, force: true })
  try {
    // verbatimSymlinks: by default cpSync rewrites a relative link into an absolute path of the
    // source. npm links a file: dependency relatively, so the rewrite pointed the packages of a
    // worktree at the primary checkout and its tests ran against the code of the primary.
    cpSync(source, partial, { recursive: true, verbatimSymlinks: true })
  } catch (cause) {
    rmSync(partial, { recursive: true, force: true })
    throw new Error(`the directory ${source} cannot be copied into ${destination}: ${(cause as Error).message}`, {
      cause,
    })
  }
  if (existsSync(destination)) {
    rmSync(partial, { recursive: true, force: true })
    return false
  }
  renameSync(partial, destination)
  return true
}
