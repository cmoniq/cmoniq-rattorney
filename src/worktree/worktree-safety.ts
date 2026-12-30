import { accessSync, constants, existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { git, gitInCheckout } from "../hooks/git-commands.js"
import {
  createProcessInsideWorktreeFinder,
  LANDED_REF,
  readRepoRefSnapshot,
  resolveWorktreeGitDir,
  type LandedMarkRef,
  type RepoRefSnapshot,
} from "./read-worktree-snapshot.js"

export {
  createProcessInsideWorktreeFinder,
  LANDED_REF,
  readRepoRefSnapshot,
  resolveWorktreeGitDir,
  type LandedMarkRef,
  type RepoRefSnapshot,
} from "./read-worktree-snapshot.js"

/**
 * Safety predicates shared by `cleanWorktrees` and session-end worktree reclamation.
 *
 * Every predicate fails closed: unreadable git state, in-progress operations, active
 * processes, future timestamps, or sandbox-hidden parent directories keep the worktree.
 */

/** Default minimum inactivity age before an untouched session worktree is reclaimed by periodic sweeps (1 hour). */
export const DEFAULT_UNTOUCHED_AGE_MS = 3_600_000

/** Default inactivity age before a protected dirty or unlanded worktree is surfaced in `needsAttention` (6 hours). */
export const DEFAULT_ATTENTION_AGE_MS = 6 * 3_600_000

const LANDED_NAMESPACES = [LANDED_REF] as const
const GIT_OPERATION_MARKERS = [
  "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "sequencer", "rebase-merge", "rebase-apply",
] as const

/** Whether a branch belongs to a session worktree (`session/*`). */
export function isSessionBranch(branch: string): boolean {
  return branch.startsWith("session/")
}

/** Whether a branch belongs to a taskybara batch attempt (`session/taskybara-*`). */
export function isTaskybaraBranch(branch: string): boolean {
  return branch.startsWith("session/taskybara-")
}

/** Whether `ref` exists in `repoRoot`. */
export function refExists(repoRoot: string, ref: string): boolean {
  try {
    git(repoRoot, ["show-ref", "--verify", "--quiet", ref])
    return true
  } catch {
    return false
  }
}

/** Whether `sha` is an ancestor of `ref` in `repoRoot`. */
export function isAncestorOfRef(repoRoot: string, sha: string, ref: string): boolean {
  if (!sha || !refExists(repoRoot, ref)) return false
  try {
    git(repoRoot, ["merge-base", "--is-ancestor", sha, ref])
    return true
  } catch {
    return false
  }
}

/** Whether `sha` is already reachable from local `main` or `origin/main`. */
export function isHeadInBase(repoRoot: string, sha: string, refs?: RepoRefSnapshot): boolean {
  if (!sha) return false
  if (refs) {
    if (sha === refs.mainSha || sha === refs.originMainSha) return true
    if (refs.mainSha !== undefined) {
      try {
        git(repoRoot, ["merge-base", "--is-ancestor", sha, "refs/heads/main"])
        return true
      } catch {
        // Fall through to origin/main check.
      }
    }
    if (refs.originMainSha !== undefined) {
      try {
        git(repoRoot, ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"])
        return true
      } catch {
        return false
      }
    }
    return false
  }
  return isAncestorOfRef(repoRoot, sha, "refs/heads/main") ||
    isAncestorOfRef(repoRoot, sha, "refs/remotes/origin/main")
}

/**
 * Whether every commit in `worktreePath` ahead of `origin/main` (or `main`) already has a
 * patch-equivalent commit in that base branch (`git cherry <base> HEAD` returns zero `+` entries).
 *
 * Fails closed: returns `false` on any git error, missing base ref, or single `+` commit.
 */
export function isPatchEquivalentInBase(repoRoot: string, worktreePath: string): boolean {
  const baseRef = refExists(repoRoot, "refs/remotes/origin/main")
    ? "refs/remotes/origin/main"
    : refExists(repoRoot, "refs/heads/main")
      ? "refs/heads/main"
      : undefined
  if (!baseRef) return false
  try {
    const out = gitInCheckout(worktreePath, ["cherry", baseRef, "HEAD"])
    const lines = out.split("\n").map((l) => l.trim()).filter(Boolean)
    return lines.every((line) => line.startsWith("- "))
  } catch {
    return false
  }
}

/** Parse a landing mark timestamp suffix (epoch seconds, YYYY-MM-DD, or UTC stamp with dashes). */
function parseMarkTimeMs(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw) * 1000
  const iso = raw.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z")
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Whether a `logs/HEAD` reflog message is a lossless fast-forward base refresh. */
function isFastForwardRefreshMessage(message: string): boolean {
  return /^merge (?:origin\/)?main: Fast-forward$/.test(message)
}

/** Whether a `logs/HEAD` reflog message reflects only worktree creation or lossless base fast-forward. */
function isCreationOrRefreshMessage(message: string): boolean {
  return (
    message === "" ||
    message === "reset: moving to HEAD" ||
    isFastForwardRefreshMessage(message)
  )
}

function selectBestLandedRef(
  repoRoot: string,
  entries: readonly LandedMarkRef[],
  commit: string,
  nowMs: number,
): string | undefined {
  let bestRef: string | undefined
  let bestTime = -1
  for (const { ref, target } of entries) {
    if (commit && target !== commit) {
      try {
        git(repoRoot, ["merge-base", "--is-ancestor", target, commit])
      } catch {
        continue
      }
    }
    const slash = ref.lastIndexOf("/")
    const timeMs = slash > 0 ? parseMarkTimeMs(ref.slice(slash + 1)) : undefined
    if (timeMs === undefined || timeMs > nowMs) continue
    if (timeMs >= bestTime) {
      bestTime = timeMs
      bestRef = ref
    }
  }
  return bestRef
}

/**
 * Find the newest landed mark for `branch` pointing at `commit` (or an ancestor of `commit`
 * when `commit` itself is already in the base ref after a clean fast-forward refresh) whose
 * timestamp is not in the future.
 */
export function findLandedMark(
  repoRoot: string,
  branch: string,
  commit: string,
  nowMs: number,
  refs?: RepoRefSnapshot,
): string | undefined {
  if (!branch) return undefined
  if (refs) {
    const entries = refs.landedByBranch.get(branch)
    if (!entries || entries.length === 0) return undefined
    const baseRef = refs.originMainSha !== undefined ? "refs/remotes/origin/main" : "refs/heads/main"
    const baseSha = refs.originMainSha ?? refs.mainSha
    const commitInBase =
      !commit ||
      commit === baseSha ||
      (baseSha !== undefined && isAncestorOfRef(repoRoot, commit, baseRef))
    if (!commitInBase) return undefined
    return selectBestLandedRef(repoRoot, entries, commit, nowMs)
  }
  const hasOriginMain = refExists(repoRoot, "refs/remotes/origin/main")
  const baseRef = hasOriginMain ? "refs/remotes/origin/main" : "refs/heads/main"
  const commitInBase = commit ? isAncestorOfRef(repoRoot, commit, baseRef) : true
  if (commit && !commitInBase) return undefined

  const entries: LandedMarkRef[] = []
  for (const namespace of LANDED_NAMESPACES) {
    let lines = ""
    try {
      lines = git(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", `${namespace}/${branch}`])
    } catch {
      continue
    }
    for (const line of lines.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const space = trimmed.indexOf(" ")
      if (space <= 0) continue
      entries.push({ ref: trimmed.slice(0, space), target: trimmed.slice(space + 1).trim() })
    }
  }
  return selectBestLandedRef(repoRoot, entries, commit, nowMs)
}

/** Whether a merge, rebase, cherry-pick, revert, or bisect is currently running in `worktreePath`. */
export function hasOperationInProgress(worktreePath: string): boolean {
  const gitDir = resolveWorktreeGitDir(worktreePath)
  if (gitDir !== undefined) {
    return GIT_OPERATION_MARKERS.some((marker) => existsSync(join(gitDir, marker)))
  }
  for (const marker of GIT_OPERATION_MARKERS) {
    try {
      const markerPath = gitInCheckout(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", marker]).trim()
      if (markerPath && existsSync(markerPath)) return true
    } catch {
      return true
    }
  }
  return false
}

/** Return the PID of any readable process whose cwd lies inside `worktreePath`, else undefined. */
export function processInsideWorktree(worktreePath: string): string | undefined {
  return createProcessInsideWorktreeFinder()(worktreePath)
}

/**
 * Whether the parent directory of `worktreePath` is genuinely visible and writable on disk.
 *
 * Inside an IDE Linux sandbox, sibling parent directories (e.g. `/home/user/projects`) are
 * mounted as synthetic read-only tmpfs directories hiding host sibling worktrees. Failing
 * closed when the parent is missing or read-only prevents corrupting live host worktrees.
 */
export function canVerifyParentDir(worktreePath: string): boolean {
  const parent = dirname(resolve(worktreePath))
  if (!existsSync(parent)) return false
  try {
    accessSync(parent, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Parsed summary of a worktree's `logs/HEAD` reflog. */
export interface ReflogSummary {
  readonly ok: boolean
  /** True when every reflog entry is only creation or `reset: moving to HEAD` or fast-forward refresh. */
  readonly onlyCreation: boolean
  /** Latest timestamp of any reflog entry. */
  readonly latestMs: number
  /** Latest timestamp of a non-refresh reflog entry (ignoring `merge (origin/)?main: Fast-forward`). */
  readonly latestActivityMs: number
  readonly oldestMs: number
}

/** Inspect a worktree's `logs/HEAD` reflog timestamps and messages. */
export function inspectHeadReflog(worktreePath: string): ReflogSummary {
  const empty: ReflogSummary = { ok: false, onlyCreation: false, latestMs: 0, latestActivityMs: 0, oldestMs: 0 }
  const gitDir = resolveWorktreeGitDir(worktreePath)
  let logPath = gitDir !== undefined ? join(gitDir, "logs", "HEAD") : ""
  if (!logPath) {
    try {
      logPath = gitInCheckout(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"]).trim()
    } catch {
      return empty
    }
  }
  if (!logPath || !existsSync(logPath)) return empty
  let lines: string[]
  try {
    lines = readFileSync(logPath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
  } catch {
    return empty
  }
  if (lines.length === 0) return empty

  let onlyCreation = true
  let latestMs = -1
  let latestActivityMs = -1
  let oldestMs = Number.POSITIVE_INFINITY
  for (const line of lines) {
    const tab = line.indexOf("\t")
    const meta = tab >= 0 ? line.slice(0, tab) : line
    const msg = tab >= 0 ? line.slice(tab + 1).trim() : ""
    if (!isCreationOrRefreshMessage(msg)) onlyCreation = false
    const tokens = meta.trim().split(/\s+/)
    const rawEpoch = tokens.length >= 2 ? tokens[tokens.length - 2] : ""
    if (!/^\d+$/.test(rawEpoch)) return empty
    const tsMs = Number(rawEpoch) * 1000
    if (tsMs > latestMs) latestMs = tsMs
    if (!isFastForwardRefreshMessage(msg) && tsMs > latestActivityMs) latestActivityMs = tsMs
    if (tsMs < oldestMs) oldestMs = tsMs
  }
  const resolvedActivityMs = latestActivityMs >= 0 ? latestActivityMs : oldestMs
  return { ok: true, onlyCreation, latestMs, latestActivityMs: resolvedActivityMs, oldestMs }
}

/** Delete any landed marks for `branch` that still point at `headSha` using CAS. */
export function deleteMatchingLandedMarks(repoRoot: string, branch: string, headSha: string): void {
  if (!branch || !headSha) return
  for (const namespace of LANDED_NAMESPACES) {
    let lines = ""
    try {
      lines = git(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", `${namespace}/${branch}`])
    } catch {
      continue
    }
    for (const line of lines.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const space = trimmed.indexOf(" ")
      if (space <= 0) continue
      const ref = trimmed.slice(0, space)
      const target = trimmed.slice(space + 1).trim()
      if (target !== headSha) {
        try {
          git(repoRoot, ["merge-base", "--is-ancestor", target, headSha])
        } catch {
          continue
        }
      }
      try {
        git(repoRoot, ["update-ref", "-d", ref, target])
      } catch {
        // Ref moved or already gone.
      }
    }
  }
}
