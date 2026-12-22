import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { git, gitInCheckout } from "../hooks/git-commands.js"
import { listWorktrees, type WorktreeEntry } from "./list-worktrees.js"
import { removeWorktreeAtomically } from "./remove-worktree-atomically.js"
import {
  canVerifyParentDir,
  DEFAULT_UNTOUCHED_AGE_MS,
  deleteMatchingLandedMarks,
  findLandedMark,
  hasOperationInProgress,
  inspectHeadReflog,
  isHeadInBase,
  isSessionBranch,
  isTaskybaraBranch,
  LANDED_LOCAL_REF,
  LANDED_OFFLINE_REF,
  LANDED_REF,
  processInsideWorktree,
} from "./worktree-safety.js"
import { isWorktreeDirty } from "./worktree-state.js"

/**
 * Unified cleanup of linked worktrees for a repository (SRQ-RAT-152, SRQ-HRN-040, SRQ-HRN-059).
 *
 * Reclaims three safe categories — landed-marked worktrees, untouched `session/*` worktrees,
 * and clean zero-commit failed `taskybara` attempt worktrees — while protecting dirty trees,
 * unlanded commits, active task claims, live processes, git operations, and sandbox-hidden paths.
 */

export { DEFAULT_UNTOUCHED_AGE_MS, LANDED_LOCAL_REF, LANDED_OFFLINE_REF, LANDED_REF } from "./worktree-safety.js"

/** Why a linked worktree qualifies for removal. */
export type CleanWorktreeCategory = "landed" | "untouched" | "empty-taskybara"

/** What the clean of the worktrees needs to know. */
export interface CleanWorktreesOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** Whether the worktrees are removed or only listed. */
  readonly apply: boolean
  /** Whether a task claims the worktree at that path. */
  readonly isClaimed: (path: string) => boolean
  /** Minimum inactivity age (ms) for untouched/empty session worktrees (default 1 hour). */
  readonly untouchedMinAgeMs?: number
  /** Current wall-clock time in ms (defaults to `Date.now()`). */
  readonly nowMs?: number
  /** Worktree path the cleanup command itself runs in (never removed). */
  readonly currentWorktree?: string
  /** Optional filter restricting cleanup to specific resolved worktree paths. */
  readonly targetPaths?: ReadonlySet<string>
  /** Injectable process detector (defaults to Linux `/proc` inspection). */
  readonly findProcessInside?: (path: string) => string | undefined
  /** Injectable parent-visibility check for prunable worktrees (defaults to host write check). */
  readonly canVerifyParent?: (path: string) => boolean
  /** Injectable staged-directory remover for testing atomic reclamation (defaults to recursive `rmSync`). */
  readonly removeStagedDir?: (stagedPath: string) => void
}

/** One worktree that the clean looked at. */
export interface CleanWorktreeEntry {
  /** The root of the worktree. */
  readonly path: string
  /** The branch of the worktree. */
  readonly branch: string
  /** Safe removal category when eligible; omitted when kept. */
  readonly category?: CleanWorktreeCategory
  /** Whether the worktree was removed. */
  readonly removed: boolean
  /** Why the worktree was kept, empty when it may be or was removed. */
  readonly reason: string
}

/** What the clean of the worktrees has done. */
export interface CleanWorktreesResult {
  /** Every linked worktree the clean looked at. */
  readonly entries: readonly CleanWorktreeEntry[]
  /** The worktrees that were removed. */
  readonly removed: readonly string[]
}

/** The first landed ref naming `branch`, or empty string when none exists. */
export function landedRefOf(repoRoot: string, branch: string): string {
  for (const namespace of [LANDED_REF, LANDED_LOCAL_REF, LANDED_OFFLINE_REF]) {
    try {
      const refs = git(repoRoot, ["for-each-ref", "--format=%(refname)", `${namespace}/${branch}`])
      const first = refs.split("\n").map((line) => line.trim()).find((line) => line !== "")
      if (first) return first
    } catch {
      continue
    }
  }
  return ""
}

interface Assessment {
  readonly category?: CleanWorktreeCategory
  readonly headSha: string
  readonly reason: string
}

function headShaOf(entry: WorktreeEntry): string {
  if (entry.head) return entry.head
  try {
    return gitInCheckout(entry.path, ["rev-parse", "HEAD"]).trim()
  } catch {
    return ""
  }
}

function assessEntry(
  repoRoot: string,
  entry: WorktreeEntry,
  options: {
    readonly isClaimed: (path: string) => boolean
    readonly untouchedMinAgeMs: number
    readonly nowMs: number
    readonly currentWorktree?: string
    readonly findProcessInside: (path: string) => string | undefined
    readonly canVerifyParent: (path: string) => boolean
  },
): Assessment {
  if (options.currentWorktree && resolve(entry.path) === resolve(options.currentWorktree)) {
    return { headSha: "", reason: "it is the worktree the command runs in" }
  }
  if (entry.branch === "") return { headSha: "", reason: "it is a detached worktree" }
  if (entry.branch === "main") return { headSha: "", reason: "it is the branch main" }
  if (entry.locked) return { headSha: "", reason: "it is locked" }
  if (entry.prunable || !existsSync(entry.path)) {
    return {
      headSha: "",
      reason: options.canVerifyParent(entry.path)
        ? "it is prunable (directory missing on disk; inspect its branch before pruning)"
        : "reported prunable, but parent directory is not writable/visible (likely hidden by an IDE sandbox)",
    }
  }

  const headSha = headShaOf(entry)
  if (!headSha) return { headSha: "", reason: "its HEAD commit could not be read" }

  if (isWorktreeDirty(entry.path)) return { headSha, reason: "the working tree carries a change" }
  if (hasOperationInProgress(entry.path)) return { headSha, reason: "a git operation is in progress" }
  const pid = options.findProcessInside(entry.path)
  if (pid !== undefined) return { headSha, reason: `process ${pid} works inside it` }
  if (options.isClaimed(entry.path)) return { headSha, reason: "a task claims it" }

  let category: CleanWorktreeCategory | undefined
  if (findLandedMark(repoRoot, entry.branch, headSha, options.nowMs)) {
    category = "landed"
  } else if (isSessionBranch(entry.branch) && isHeadInBase(repoRoot, headSha)) {
    const reflog = inspectHeadReflog(entry.path)
    if (!reflog.ok) {
      return { headSha, reason: "no landing has marked it as landed (reflog missing or unreadable)" }
    }
    if (reflog.latestMs > options.nowMs) {
      return { headSha, reason: "its reflog timestamp lies in the future" }
    }
    const ageMs = options.nowMs - reflog.latestMs
    if (isTaskybaraBranch(entry.branch)) {
      if (ageMs < options.untouchedMinAgeMs) {
        return { headSha, reason: `empty taskybara worktree is younger than ${Math.ceil(options.untouchedMinAgeMs / 60_000)} minute(s)` }
      }
      category = "empty-taskybara"
    } else if (reflog.onlyCreation) {
      if (ageMs < options.untouchedMinAgeMs) {
        return { headSha, reason: `untouched session worktree is younger than ${Math.ceil(options.untouchedMinAgeMs / 60_000)} minute(s)` }
      }
      category = "untouched"
    } else {
      return { headSha, reason: "no landing has marked it as landed" }
    }
  } else {
    return { headSha, reason: "no landing has marked it as landed" }
  }

  return { category, headSha, reason: "" }
}

function branchInUse(repoRoot: string, branch: string): boolean {
  return listWorktrees(repoRoot).some((wt) => wt.branch === branch)
}

/**
 * List the linked worktrees that may go, and remove them when the command is told to.
 *
 * The primary checkout is never a candidate: it holds the repository itself.
 */
export function cleanWorktrees(options: CleanWorktreesOptions): CleanWorktreesResult {
  const entries: CleanWorktreeEntry[] = []
  const removed: string[] = []
  const untouchedMinAgeMs = options.untouchedMinAgeMs ?? DEFAULT_UNTOUCHED_AGE_MS
  const nowMs = options.nowMs ?? Date.now()
  const findProcessInside = options.findProcessInside ?? processInsideWorktree
  const canVerifyParent = options.canVerifyParent ?? canVerifyParentDir
  const targetPaths = options.targetPaths
    ? new Set([...options.targetPaths].map((p) => resolve(p)))
    : undefined

  for (const entry of listWorktrees(options.repoRoot)) {
    if (entry.primary) continue
    if (targetPaths && !targetPaths.has(resolve(entry.path))) continue
    const assessed = assessEntry(options.repoRoot, entry, {
      isClaimed: options.isClaimed,
      untouchedMinAgeMs,
      nowMs,
      currentWorktree: options.currentWorktree,
      findProcessInside,
      canVerifyParent,
    })
    if (assessed.reason !== "" || !assessed.category) {
      entries.push({ path: entry.path, branch: entry.branch, removed: false, reason: assessed.reason })
      continue
    }
    if (options.apply) {
      removeWorktreeAtomically({
        repoRoot: options.repoRoot,
        worktreePath: entry.path,
        afterPrune: () => {
          if (entry.branch !== "" && !branchInUse(options.repoRoot, entry.branch)) {
            try {
              git(options.repoRoot, ["update-ref", "-d", `refs/heads/${entry.branch}`, assessed.headSha])
            } catch {
              // Leave branch alone if it moved concurrently.
            }
          }
          deleteMatchingLandedMarks(options.repoRoot, entry.branch, assessed.headSha)
        },
        ...(options.removeStagedDir ? { removeStagedDir: options.removeStagedDir } : {}),
      })
    }
    entries.push({
      path: entry.path,
      branch: entry.branch,
      category: assessed.category,
      removed: options.apply,
      reason: "",
    })
    if (options.apply) removed.push(entry.path)
  }
  return { entries, removed }
}
