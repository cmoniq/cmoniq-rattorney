import { accessSync, constants, existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { git, gitInCheckout } from "../hooks/git-commands.js"

/**
 * Safety predicates shared by `cleanWorktrees` and session-end worktree reclamation.
 *
 * Every predicate fails closed: unreadable git state, in-progress operations, active
 * processes, future timestamps, or sandbox-hidden parent directories keep the worktree.
 */

/** Default minimum inactivity age before an untouched session worktree is reclaimed by periodic sweeps (1 hour). */
export const DEFAULT_UNTOUCHED_AGE_MS = 3_600_000

/** The ref namespace of a landing that reached a remote. */
export const LANDED_REF = "refs/landed"
/** The ref namespace of a landing that stayed on this machine. */
export const LANDED_LOCAL_REF = "refs/landed-local"
/** The ref namespace of a legacy offline landing mark. */
export const LANDED_OFFLINE_REF = "refs/landed-offline"

const LANDED_NAMESPACES = [LANDED_REF, LANDED_LOCAL_REF, LANDED_OFFLINE_REF] as const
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
export function isHeadInBase(repoRoot: string, sha: string): boolean {
  return isAncestorOfRef(repoRoot, sha, "refs/heads/main") ||
    isAncestorOfRef(repoRoot, sha, "refs/remotes/origin/main")
}

/** Parse a landing mark timestamp suffix (epoch seconds, YYYY-MM-DD, or UTC stamp with dashes). */
function parseMarkTimeMs(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw) * 1000
  const iso = raw.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z")
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Find the newest landed mark for `branch` pointing at `commit` (when given) whose target
 * commit is already in the expected base ref and whose timestamp is not in the future.
 */
export function findLandedMark(
  repoRoot: string,
  branch: string,
  commit: string,
  nowMs: number,
): string | undefined {
  if (!branch) return undefined
  let bestRef: string | undefined
  let bestTime = -1
  const hasOriginMain = refExists(repoRoot, "refs/remotes/origin/main")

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
      if (commit && target !== commit) continue
      const slash = ref.lastIndexOf("/")
      const timeMs = slash > 0 ? parseMarkTimeMs(ref.slice(slash + 1)) : undefined
      if (timeMs === undefined || timeMs > nowMs) continue
      const baseRef = namespace === LANDED_REF && hasOriginMain
        ? "refs/remotes/origin/main"
        : "refs/heads/main"
      if (commit && !isAncestorOfRef(repoRoot, commit, baseRef)) continue
      if (timeMs >= bestTime) {
        bestTime = timeMs
        bestRef = ref
      }
    }
  }
  return bestRef
}

/** Whether a merge, rebase, cherry-pick, revert, or bisect is currently running in `worktreePath`. */
export function hasOperationInProgress(worktreePath: string): boolean {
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
  if (process.platform !== "linux" || !existsSync("/proc")) return undefined
  const target = resolve(worktreePath)
  const prefix = `${target}/`
  let entries: string[]
  try {
    entries = readdirSync("/proc")
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cwd = readlinkSync(`/proc/${entry}/cwd`)
      if (cwd === target || cwd.startsWith(prefix)) return entry
    } catch {
      // Processes of other users or exited PIDs cannot be read.
    }
  }
  return undefined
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
  /** True when every reflog entry is only creation or `reset: moving to HEAD`. */
  readonly onlyCreation: boolean
  readonly latestMs: number
  readonly oldestMs: number
}

/** Inspect a worktree's `logs/HEAD` reflog timestamps and messages. */
export function inspectHeadReflog(worktreePath: string): ReflogSummary {
  const empty: ReflogSummary = { ok: false, onlyCreation: false, latestMs: 0, oldestMs: 0 }
  let logPath = ""
  try {
    logPath = gitInCheckout(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"]).trim()
  } catch {
    return empty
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
  let oldestMs = Number.POSITIVE_INFINITY
  for (const line of lines) {
    const tab = line.indexOf("\t")
    const meta = tab >= 0 ? line.slice(0, tab) : line
    const msg = tab >= 0 ? line.slice(tab + 1).trim() : ""
    if (msg !== "" && msg !== "reset: moving to HEAD") onlyCreation = false
    const tokens = meta.trim().split(/\s+/)
    const rawEpoch = tokens.length >= 2 ? tokens[tokens.length - 2] : ""
    if (!/^\d+$/.test(rawEpoch)) return empty
    const tsMs = Number(rawEpoch) * 1000
    if (tsMs > latestMs) latestMs = tsMs
    if (tsMs < oldestMs) oldestMs = tsMs
  }
  return { ok: true, onlyCreation, latestMs, oldestMs }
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
      if (target !== headSha) continue
      try {
        git(repoRoot, ["update-ref", "-d", ref, headSha])
      } catch {
        // Ref moved or already gone.
      }
    }
  }
}
