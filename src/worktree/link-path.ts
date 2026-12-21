import { existsSync, mkdirSync, symlinkSync } from "node:fs"
import { dirname } from "node:path"

/**
 * The link of a directory into a worktree.
 *
 * A linked directory is the same directory on the disk: the worktree reads the files of the
 * primary checkout, and a change in one is a change in the other. A worktree that already
 * holds the path keeps it - the link never replaces what is there.
 */

/**
 * Link a directory into a worktree.
 *
 * The answer is `true` when the link was made and `false` when the worktree already held the
 * path.
 */
export function linkPath(source: string, destination: string): boolean {
  if (!existsSync(source)) return false
  if (existsSync(destination)) return false
  mkdirSync(dirname(destination), { recursive: true })
  symlinkSync(source, destination, "dir")
  return true
}
