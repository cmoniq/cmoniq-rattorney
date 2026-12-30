import { statSync } from "node:fs"
import { join } from "node:path"
import { gitInCheckout } from "../hooks/git-commands.js"

/**
 * The state of a worktree: the work it holds and the commits it carries.
 *
 * Both are read from the worktree itself, so the answer is the state of that checkout and not
 * the state of the repository it belongs to.
 */

/** Combined dirty check and newest dirty-file mtime from a single `git status` invocation. */
export interface WorktreeDirtyState {
  readonly dirty: boolean
  readonly newestActivityMs?: number
}

function newestActivityFromPorcelainZ(worktreePath: string, raw: string): number | undefined {
  let newest: number | undefined
  for (const entry of raw.split("\0")) {
    if (entry.length < 4) continue
    const relPath = entry.slice(3)
    if (!relPath) continue
    try {
      const mtimeMs = statSync(join(worktreePath, relPath)).mtimeMs
      if (Number.isFinite(mtimeMs) && (newest === undefined || mtimeMs > newest)) {
        newest = mtimeMs
      }
    } catch {
      // Deleted file: fall back to worktree directory mtime below.
    }
  }
  if (newest !== undefined) return newest
  try {
    const dirMtime = statSync(worktreePath).mtimeMs
    return Number.isFinite(dirMtime) ? dirMtime : undefined
  } catch {
    return undefined
  }
}

/**
 * Inspect whether `worktreePath` carries uncommitted changes and its newest dirty modification time
 * in one `git status --porcelain -z` call.
 */
export function inspectWorktreeDirtyState(worktreePath: string): WorktreeDirtyState {
  let raw = ""
  try {
    raw = gitInCheckout(worktreePath, ["--no-optional-locks", "status", "--porcelain", "-z"])
  } catch {
    return { dirty: false }
  }
  if (raw.trim() === "") return { dirty: false }
  const newestActivityMs = newestActivityFromPorcelainZ(worktreePath, raw)
  return newestActivityMs !== undefined ? { dirty: true, newestActivityMs } : { dirty: true }
}

/**
 * Whether the working tree of a worktree carries uncommitted work.
 *
 * A worktree that cannot be read is not dirty: there is no change it could be asked about.
 */
export function isWorktreeDirty(worktreePath: string): boolean {
  return inspectWorktreeDirtyState(worktreePath).dirty
}

/**
 * Return the newest modification timestamp (epoch ms) among dirty paths in `worktreePath`,
 * or `undefined` when no dirty file mtime can be inspected.
 */
export function newestDirtyActivityMs(worktreePath: string): number | undefined {
  return inspectWorktreeDirtyState(worktreePath).newestActivityMs
}

/**
 * The commits of a worktree that the base branch does not hold.
 *
 * The count is the difference of the two histories: the commits the worktree reaches and the
 * base branch does not.
 */
export function commitsAheadOfBase(worktreePath: string, base: string): number {
  const count = gitInCheckout(worktreePath, ["rev-list", "--count", `${base}..HEAD`]).trim()
  const parsed = Number.parseInt(count, 10)
  return Number.isNaN(parsed) ? 0 : parsed
}
