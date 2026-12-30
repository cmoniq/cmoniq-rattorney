import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { git, gitInCheckout } from "../hooks/git-commands.js"
import { listWorktrees, type WorktreeEntry } from "./list-worktrees.js"
import { removeWorktreeAtomically } from "./remove-worktree-atomically.js"
import {
  canVerifyParentDir,
  createProcessInsideWorktreeFinder,
  DEFAULT_ATTENTION_AGE_MS,
  DEFAULT_UNTOUCHED_AGE_MS,
  deleteMatchingLandedMarks,
  findLandedMark,
  hasOperationInProgress,
  inspectHeadReflog,
  isHeadInBase,
  isPatchEquivalentInBase,
  isSessionBranch,
  isTaskybaraBranch,
  LANDED_REF,
  readRepoRefSnapshot,
  type RepoRefSnapshot,
} from "./worktree-safety.js"
import { inspectWorktreeDirtyState } from "./worktree-state.js"

/**
 * Unified cleanup of linked worktrees for a repository (SRQ-RAT-152, SRQ-HRN-040, SRQ-HRN-059).
 *
 * Reclaims four safe categories — landed-marked worktrees, `merged-in-base` clean `session/*`
 * worktrees (exact ancestor or patch-equivalent via `git cherry` with zero `+` commits),
 * untouched `session/*` worktrees, and clean zero-commit `taskybara` worktrees — using
 * non-refresh reflog activity timestamps while protecting dirty trees, unlanded `+` commits,
 * active task claims, live processes, git operations, the worktrees of running sessions, and
 * sandbox-hidden paths, and surfacing stale dirty or unlanded worktrees in `needsAttention`.
 */

export { DEFAULT_ATTENTION_AGE_MS, DEFAULT_UNTOUCHED_AGE_MS, LANDED_REF } from "./worktree-safety.js"

/** Why a linked worktree qualifies for removal. */
export type CleanWorktreeCategory = "landed" | "merged-in-base" | "untouched" | "empty-taskybara"

/** Why a protected linked worktree is surfaced for human attention. */
export type WorktreeAttentionKind = "stale-dirty" | "stale-unlanded" | "stale-process"

/** One protected linked worktree idle beyond `attentionMinAgeMs`. */
export interface WorktreeAttentionEntry {
  readonly path: string
  readonly branch: string
  readonly kind: WorktreeAttentionKind
  readonly idleSeconds: number
  readonly reason: string
}

/** What the clean of the worktrees needs to know. */
export interface CleanWorktreesOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** Whether the worktrees are removed or only listed. */
  readonly apply: boolean
  /** Whether a task claims the worktree at that path (and optional branch). */
  readonly isClaimed: (path: string, branch?: string) => boolean
  /** Minimum inactivity age (ms) for untouched/merged-in-base/empty session worktrees (default 1 hour). */
  readonly untouchedMinAgeMs?: number
  /** Minimum inactivity age (ms) before a protected dirty or unlanded worktree enters `needsAttention` (default 6 hours). */
  readonly attentionMinAgeMs?: number
  /** Current wall-clock time in ms (defaults to `Date.now()`). */
  readonly nowMs?: number
  /**
   * How long ago the session of the worktree at that path last did something, `undefined` when it
   * has ended or nobody knows. A session that did something within `untouchedMinAgeMs` is running,
   * and its worktree stays. The end of a session passes nothing: its worktree may go at once.
   */
  readonly sessionIdleMs?: (path: string) => number | undefined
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
  /** Protected worktrees idle beyond `attentionMinAgeMs` (`stale-dirty`, `stale-unlanded`, or `stale-process`). */
  readonly needsAttention: readonly WorktreeAttentionEntry[]
}

/** The first landed ref naming `branch`, or empty string when none exists. */
export function landedRefOf(repoRoot: string, branch: string): string {
  try {
    const refs = git(repoRoot, ["for-each-ref", "--format=%(refname)", `${LANDED_REF}/${branch}`])
    const first = refs.split("\n").map((line) => line.trim()).find((line) => line !== "")
    if (first) return first
  } catch {
    return ""
  }
  return ""
}

interface Assessment {
  readonly category?: CleanWorktreeCategory
  readonly headSha: string
  readonly reason: string
  readonly attention?: WorktreeAttentionEntry
}

function headShaOf(entry: WorktreeEntry): string {
  if (entry.head) return entry.head
  try {
    return gitInCheckout(entry.path, ["rev-parse", "HEAD"]).trim()
  } catch {
    return ""
  }
}

function staleAttentionFor(
  entry: WorktreeEntry,
  kind: WorktreeAttentionKind,
  lastActivityMs: number | undefined,
  nowMs: number,
  attentionMinAgeMs: number,
  reason: string,
): WorktreeAttentionEntry | undefined {
  if (lastActivityMs === undefined || lastActivityMs > nowMs) return undefined
  const idleMs = nowMs - lastActivityMs
  if (idleMs < attentionMinAgeMs) return undefined
  return {
    path: entry.path,
    branch: entry.branch,
    kind,
    idleSeconds: Math.floor(idleMs / 1000),
    reason,
  }
}

function assessEntry(
  repoRoot: string,
  entry: WorktreeEntry,
  options: {
    readonly isClaimed: (path: string, branch?: string) => boolean
    readonly untouchedMinAgeMs: number
    readonly attentionMinAgeMs: number
    readonly nowMs: number
    readonly sessionIdleMs?: (path: string) => number | undefined
    readonly currentWorktree?: string
    readonly findProcessInside: (path: string) => string | undefined
    readonly canVerifyParent: (path: string) => boolean
    readonly refs: RepoRefSnapshot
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

  if (hasOperationInProgress(entry.path)) return { headSha, reason: "a git operation is in progress" }
  const pid = options.findProcessInside(entry.path)
  if (pid !== undefined) {
    const reflog = inspectHeadReflog(entry.path)
    const dirtyState = inspectWorktreeDirtyState(entry.path)
    const dirtyMtime = dirtyState.dirty ? dirtyState.newestActivityMs : undefined
    const lastActivityMs =
      reflog.ok && dirtyMtime !== undefined
        ? Math.max(reflog.latestActivityMs, dirtyMtime)
        : (dirtyMtime ?? (reflog.ok ? reflog.latestActivityMs : undefined))
    const reason = `process ${pid} works inside it`
    const attention = staleAttentionFor(
      entry,
      "stale-process",
      lastActivityMs,
      options.nowMs,
      options.attentionMinAgeMs,
      reason,
    )
    return { headSha, reason, ...(attention ? { attention } : {}) }
  }
  if (options.isClaimed(entry.path, entry.branch)) return { headSha, reason: "a task claims it" }

  const dirtyState = inspectWorktreeDirtyState(entry.path)
  if (dirtyState.dirty) {
    const reflog = inspectHeadReflog(entry.path)
    const dirtyMtime = dirtyState.newestActivityMs
    const lastActivityMs =
      reflog.ok && dirtyMtime !== undefined
        ? Math.max(reflog.latestActivityMs, dirtyMtime)
        : (dirtyMtime ?? (reflog.ok ? reflog.latestActivityMs : undefined))
    const reason = "the working tree carries a change"
    const attention = staleAttentionFor(
      entry,
      "stale-dirty",
      lastActivityMs,
      options.nowMs,
      options.attentionMinAgeMs,
      reason,
    )
    return { headSha, reason, ...(attention ? { attention } : {}) }
  }

  let category: CleanWorktreeCategory | undefined
  if (findLandedMark(repoRoot, entry.branch, headSha, options.nowMs, options.refs)) {
    category = "landed"
  } else if (isSessionBranch(entry.branch)) {
    const reflog = inspectHeadReflog(entry.path)
    if (!reflog.ok) {
      return { headSha, reason: "no landing has marked it as landed (reflog missing or unreadable)" }
    }
    if (reflog.latestActivityMs > options.nowMs) {
      return { headSha, reason: "its reflog timestamp lies in the future" }
    }
    const ageMs = options.nowMs - reflog.latestActivityMs
    const inBase = isHeadInBase(repoRoot, headSha, options.refs)
    const patchMerged = !inBase && isPatchEquivalentInBase(repoRoot, entry.path)
    if (isTaskybaraBranch(entry.branch) && inBase) {
      if (ageMs < options.untouchedMinAgeMs) {
        return { headSha, reason: `empty taskybara worktree is younger than ${Math.ceil(options.untouchedMinAgeMs / 60_000)} minute(s)` }
      }
      category = "empty-taskybara"
    } else if (inBase && reflog.onlyCreation) {
      if (ageMs < options.untouchedMinAgeMs) {
        return { headSha, reason: `untouched session worktree is younger than ${Math.ceil(options.untouchedMinAgeMs / 60_000)} minute(s)` }
      }
      category = "untouched"
    } else if (inBase || patchMerged) {
      if (ageMs < options.untouchedMinAgeMs) {
        return { headSha, reason: `merged-in-base session worktree is younger than ${Math.ceil(options.untouchedMinAgeMs / 60_000)} minute(s)` }
      }
      category = "merged-in-base"
    } else {
      const reason = "no landing has marked it as landed"
      const attention = staleAttentionFor(
        entry,
        "stale-unlanded",
        reflog.latestActivityMs,
        options.nowMs,
        options.attentionMinAgeMs,
        reason,
      )
      return { headSha, reason, ...(attention ? { attention } : {}) }
    }
  } else {
    const reflog = inspectHeadReflog(entry.path)
    const reason = "no landing has marked it as landed"
    const attention = reflog.ok
      ? staleAttentionFor(
          entry,
          "stale-unlanded",
          reflog.latestActivityMs,
          options.nowMs,
          options.attentionMinAgeMs,
          reason,
        )
      : undefined
    return { headSha, reason, ...(attention ? { attention } : {}) }
  }

  const idleMs = options.sessionIdleMs?.(entry.path)
  if (idleMs !== undefined && idleMs < options.untouchedMinAgeMs) {
    return { headSha, reason: `its session was active ${Math.floor(idleMs / 60_000)} minute(s) ago` }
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
  const needsAttention: WorktreeAttentionEntry[] = []
  const untouchedMinAgeMs = options.untouchedMinAgeMs ?? DEFAULT_UNTOUCHED_AGE_MS
  const attentionMinAgeMs = options.attentionMinAgeMs ?? DEFAULT_ATTENTION_AGE_MS
  const nowMs = options.nowMs ?? Date.now()
  const findProcessInside = options.findProcessInside ?? createProcessInsideWorktreeFinder()
  const canVerifyParent = options.canVerifyParent ?? canVerifyParentDir
  const refs = readRepoRefSnapshot(options.repoRoot)
  const targetPaths = options.targetPaths
    ? new Set([...options.targetPaths].map((p) => resolve(p)))
    : undefined

  for (const entry of listWorktrees(options.repoRoot)) {
    if (entry.primary) continue
    if (targetPaths && !targetPaths.has(resolve(entry.path))) continue
    const assessed = assessEntry(options.repoRoot, entry, {
      isClaimed: options.isClaimed,
      untouchedMinAgeMs,
      attentionMinAgeMs,
      nowMs,
      sessionIdleMs: options.sessionIdleMs,
      currentWorktree: options.currentWorktree,
      findProcessInside,
      canVerifyParent,
      refs,
    })
    if (assessed.attention) needsAttention.push(assessed.attention)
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
  return { entries, removed, needsAttention }
}
