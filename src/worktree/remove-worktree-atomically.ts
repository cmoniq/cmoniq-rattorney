import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { git } from "../hooks/git-commands.js"
import { WORKTREES_DIR } from "./create-worktree.js"

/**
 * Atomic removal and targeted metadata pruning for linked worktrees (SRQ-RAT-152).
 *
 * Renames the worktree directory into a same-filesystem staging path before pruning its
 * `.git/worktrees/<id>` metadata and deleting the staged directory, so a mid-delete
 * interruption (e.g. IDE hook timeout) can never leave a partial directory without `.git`
 * at `.worktrees/<slug>`.
 */

/** Staging directory inside `.worktrees/` holding renamed directories awaiting unlink. */
export const WORKTREE_TRASH_DIR = ".trash"

const EXTERNAL_TRASH_PREFIX = ".rattorney-trash-"
const GITDIR_PREFIX = "gitdir:"
const STAGED_PID_PATTERN = /-(\d+)-\d+-[0-9a-f]{8}$/

/** Options for atomic linked-worktree removal. */
export interface RemoveWorktreeAtomicallyOptions {
  readonly repoRoot: string
  readonly worktreePath: string
  /** Runs immediately after rename + admin-dir prune, before the slow recursive unlink. */
  readonly afterPrune?: () => void
  /** Injectable directory remover (defaults to recursive `rmSync`). */
  readonly removeStagedDir?: (stagedPath: string) => void
}

function defaultRemoveDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

function canonicalParentJoin(targetPath: string): string {
  const resolved = resolve(targetPath)
  try {
    return join(realpathSync(dirname(resolved)), basename(resolved))
  } catch {
    return resolved
  }
}

function sameWorktreePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b) || canonicalParentJoin(a) === canonicalParentJoin(b)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === "EPERM"
  }
}

/**
 * Atomically move `worktreePath` out of its live slot into a same-filesystem staging path.
 *
 * Returns the staged path, or `undefined` if `worktreePath` did not exist on disk.
 */
export function stageWorktreeForRemoval(repoRoot: string, worktreePath: string): string | undefined {
  const resolvedTarget = resolve(worktreePath)
  if (!existsSync(resolvedTarget)) return undefined

  const worktreesRoot = resolve(repoRoot, WORKTREES_DIR)
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
  let staged: string
  if (sameWorktreePath(dirname(resolvedTarget), worktreesRoot)) {
    const trashDir = join(worktreesRoot, WORKTREE_TRASH_DIR)
    mkdirSync(trashDir, { recursive: true })
    staged = join(trashDir, `${basename(resolvedTarget)}-${suffix}`)
  } else {
    staged = join(dirname(resolvedTarget), `${EXTERNAL_TRASH_PREFIX}${basename(resolvedTarget)}-${suffix}`)
  }
  renameSync(resolvedTarget, staged)
  return staged
}

function readGitdirPointer(gitFile: string): string | undefined {
  if (!existsSync(gitFile)) return undefined
  try {
    if (!statSync(gitFile).isFile()) return undefined
    const raw = readFileSync(gitFile, "utf8").trim()
    if (!raw.startsWith(GITDIR_PREFIX)) return undefined
    const target = raw.slice(GITDIR_PREFIX.length).trim()
    return target === "" ? undefined : resolve(dirname(gitFile), target)
  } catch {
    return undefined
  }
}

/**
 * Remove only the `<gitCommonDir>/worktrees/<id>` metadata entry belonging to `worktreePath`.
 *
 * Avoids global `git worktree prune`, which would destroy metadata for unrelated or
 * sandbox-hidden sibling worktrees. Works even when `<worktreePath>/.git` is already missing.
 */
export function pruneWorktreeAdmin(repoRoot: string, worktreePath: string, stagedPath?: string): void {
  const commonDir = resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]).trim())
  const adminRoot = join(commonDir, "worktrees")
  if (!existsSync(adminRoot)) return

  if (stagedPath) {
    const pointed = readGitdirPointer(join(stagedPath, ".git"))
    if (pointed && sameWorktreePath(dirname(pointed), adminRoot)) {
      rmSync(pointed, { recursive: true, force: true })
      return
    }
  }

  for (const name of readdirSync(adminRoot)) {
    const adminDir = join(adminRoot, name)
    const gitdirFile = join(adminDir, "gitdir")
    if (!existsSync(gitdirFile)) continue
    try {
      const recordedGitFile = resolve(adminDir, readFileSync(gitdirFile, "utf8").trim())
      if (sameWorktreePath(dirname(recordedGitFile), worktreePath)) {
        rmSync(adminDir, { recursive: true, force: true })
      }
    } catch {
      // Skip unreadable entries; fail closed on unrelated worktrees.
    }
  }
}

/** Recursively delete a staged directory left by `stageWorktreeForRemoval`. */
export function deleteStagedDirectory(
  stagedPath: string | undefined,
  removeDir?: (path: string) => void,
): void {
  if (!stagedPath) return
  ;(removeDir ?? defaultRemoveDir)(stagedPath)
}

/** Best-effort sweep of dead-PID leftovers in `.worktrees/.trash/` from earlier interrupted removals. */
export function sweepStaleWorktreeTrash(repoRoot: string, removeDir?: (path: string) => void): void {
  const trashDir = join(resolve(repoRoot, WORKTREES_DIR), WORKTREE_TRASH_DIR)
  if (!existsSync(trashDir)) return
  const remove = removeDir ?? defaultRemoveDir
  for (const entry of readdirSync(trashDir)) {
    const match = STAGED_PID_PATTERN.exec(entry)
    if (!match) continue
    const pid = Number.parseInt(match[1] ?? "", 10)
    if (isProcessAlive(pid)) continue
    try {
      remove(join(trashDir, entry))
    } catch {
      // Best-effort cleanup of stale trash.
    }
  }
}

/**
 * Remove a linked worktree atomically: rename aside, prune its git admin entry, run any
 * branch/ref cleanup (`afterPrune`), delete the staged tree, and sweep dead-PID trash.
 */
export function removeWorktreeAtomically(options: RemoveWorktreeAtomicallyOptions): void {
  const staged = stageWorktreeForRemoval(options.repoRoot, options.worktreePath)
  pruneWorktreeAdmin(options.repoRoot, options.worktreePath, staged)
  options.afterPrune?.()
  deleteStagedDirectory(staged, options.removeStagedDir)
  sweepStaleWorktreeTrash(options.repoRoot, options.removeStagedDir)
}
