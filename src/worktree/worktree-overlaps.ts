import { existsSync } from "node:fs"
import { git } from "../hooks/git-commands.js"
import { listWorktrees } from "./list-worktrees.js"
import { refExists } from "./worktree-safety.js"

/**
 * Lightweight, read-only overlap and drift detection across linked worktrees (SRQ-RAT-072).
 *
 * Complements `checkScopeOf` (which tracks open requests) by also inspecting:
 *   1. committed-but-unlanded changes in sibling linked worktrees, and
 *   2. files modified on `origin/main` (or `main`) since the current worktree branched.
 *
 * Every check reads pure git metadata and fails open on unreadable or mock checkouts so it
 * never blocks writes or slows down normal turns.
 */

const ORIGIN_MAIN_REF = "refs/remotes/origin/main"
const ORIGIN_MAIN_NAME = "origin/main"
const LOCAL_MAIN_REF = "refs/heads/main"
const LOCAL_MAIN_NAME = "main"

/** A path touched by unlanded commits in another linked worktree. */
export interface SiblingBranchOverlap {
  readonly path: string
  readonly branch: string
  readonly commitsAhead: number
}

/** Files modified on the upstream base branch since this worktree diverged. */
export interface UpstreamFileDrift {
  readonly behind: number
  readonly baseRef: string
  readonly baseSha: string
  readonly overlappingPaths: readonly string[]
}

function resolveBase(repoRoot: string): { ref: string; name: string } | undefined {
  if (refExists(repoRoot, ORIGIN_MAIN_REF)) return { ref: ORIGIN_MAIN_REF, name: ORIGIN_MAIN_NAME }
  if (refExists(repoRoot, LOCAL_MAIN_REF)) return { ref: LOCAL_MAIN_REF, name: LOCAL_MAIN_NAME }
  return undefined
}

function nonEmptyLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

/** Find paths in `paths` that also appear in unlanded commits of other linked worktrees. */
export function findUnlandedSiblingOverlaps(options: {
  readonly repoRoot: string
  readonly currentBranch: string
  readonly paths: readonly string[]
  readonly isolatedBranches?: ReadonlySet<string>
}): SiblingBranchOverlap[] {
  if (options.paths.length === 0 || !existsSync(options.repoRoot)) return []
  try {
    const base = resolveBase(options.repoRoot)
    if (!base) return []

    const isolated = options.isolatedBranches ?? new Set<string>()
    const siblingBranches = new Set<string>()
    for (const entry of listWorktrees(options.repoRoot)) {
      if (entry.primary || entry.prunable || !entry.branch) continue
      if (entry.branch === options.currentBranch || isolated.has(entry.branch)) continue
      siblingBranches.add(entry.branch)
    }
    if (siblingBranches.size === 0) return []

    const unmerged = nonEmptyLines(
      git(options.repoRoot, ["for-each-ref", "--format=%(refname:short)", `--no-merged=${base.ref}`, "refs/heads/"]),
    ).filter((branch) => siblingBranches.has(branch))
    if (unmerged.length === 0) return []

    const wanted = new Set(options.paths)
    const overlaps: SiblingBranchOverlap[] = []
    for (const branch of unmerged) {
      const changed = nonEmptyLines(
        git(options.repoRoot, ["diff", "--name-only", `${base.ref}...refs/heads/${branch}`]),
      )
      const matched = changed.filter((path) => wanted.has(path))
      if (matched.length === 0) continue
      const commitsAhead = Number(
        git(options.repoRoot, ["rev-list", "--count", `${base.ref}..refs/heads/${branch}`]).trim(),
      )
      for (const path of matched) {
        overlaps.push({ path, branch, commitsAhead: Number.isFinite(commitsAhead) ? commitsAhead : 1 })
      }
    }
    return overlaps
  } catch {
    return []
  }
}

/** Detect files that changed on the base branch since this worktree branched. */
export function findUpstreamFileDrift(options: {
  readonly repoRoot: string
  readonly paths?: readonly string[]
}): UpstreamFileDrift | undefined {
  if (!existsSync(options.repoRoot)) return undefined
  try {
    const base = resolveBase(options.repoRoot)
    if (!base) return undefined
    const headSha = git(options.repoRoot, ["rev-parse", "HEAD"]).trim()
    const baseSha = git(options.repoRoot, ["rev-parse", base.ref]).trim()
    if (!headSha || !baseSha || headSha === baseSha) return undefined

    const mergeBase = git(options.repoRoot, ["merge-base", base.ref, headSha]).trim()
    if (!mergeBase || mergeBase === baseSha) return undefined

    const upstreamChanged = new Set(
      nonEmptyLines(git(options.repoRoot, ["diff", "--name-only", `${mergeBase}..${base.ref}`])),
    )
    if (upstreamChanged.size === 0) return undefined

    const candidates = options.paths
      ? [...new Set(options.paths)]
      : [
          ...new Set([
            ...nonEmptyLines(git(options.repoRoot, ["diff", "--name-only", `${mergeBase}..HEAD`])),
            ...nonEmptyLines(git(options.repoRoot, ["--no-optional-locks", "diff", "--name-only", "HEAD"])),
          ]),
        ]
    const overlappingPaths = candidates.filter((path) => upstreamChanged.has(path))
    if (overlappingPaths.length === 0) return undefined

    const behind = Number(git(options.repoRoot, ["rev-list", "--count", `HEAD..${base.ref}`]).trim())
    return {
      behind: Number.isFinite(behind) ? behind : 1,
      baseRef: base.name,
      baseSha,
      overlappingPaths,
    }
  } catch {
    return undefined
  }
}

/** Build a deduplicated prompt-time drift advisory when upstream modified files on this branch. */
export function promptDriftAdvisory(options: {
  readonly sessionId: string
  readonly repoRoot: string
  readonly warned: Set<string>
}): string | undefined {
  const drift = findUpstreamFileDrift({ repoRoot: options.repoRoot })
  if (!drift) return undefined
  const key = `${options.sessionId}:prompt-drift:${drift.baseSha}:${drift.overlappingPaths.join(",")}`
  if (options.warned.has(key)) return undefined
  options.warned.add(key)
  return `Note: ${drift.baseRef} is ${drift.behind} commit(s) ahead and changed file(s) this branch also modified: ${drift.overlappingPaths.join(", ")}. Rebase onto ${drift.baseRef} soon to keep conflicts small.`
}

/** Build deduplicated write-time advisories for unlanded sibling worktrees and upstream drift. */
export function writeOverlapAdvisories(options: {
  readonly sessionId: string
  readonly repoRoot: string
  readonly currentBranch: string
  readonly paths: readonly string[]
  readonly isolatedBranches?: ReadonlySet<string>
  readonly alreadyWarnedPairs?: ReadonlySet<string>
  readonly warned: Set<string>
}): string[] {
  const notices: string[] = []
  const siblings = findUnlandedSiblingOverlaps({
    repoRoot: options.repoRoot,
    currentBranch: options.currentBranch,
    paths: options.paths,
    isolatedBranches: options.isolatedBranches,
  }).filter((overlap) => {
    if (options.alreadyWarnedPairs?.has(`${overlap.branch}:${overlap.path}`)) return false
    const key = `${options.sessionId}:sibling:${overlap.branch}:${overlap.path}`
    if (options.warned.has(key)) return false
    options.warned.add(key)
    return true
  })
  if (siblings.length > 0) {
    notices.push(
      [
        "Note: another worktree holds unlanded commits touching the same path(s) - expect a rebase conflict when landing:",
        ...siblings.map(
          (s) => `  ${s.path} - branch ${s.branch} (${s.commitsAhead} unlanded commit(s))`,
        ),
      ].join("\n"),
    )
  }

  const drift = findUpstreamFileDrift({ repoRoot: options.repoRoot, paths: options.paths })
  if (drift) {
    const unseen = drift.overlappingPaths.filter((path) => {
      const key = `${options.sessionId}:drift:${drift.baseSha}:${path}`
      if (options.warned.has(key)) return false
      options.warned.add(key)
      return true
    })
    if (unseen.length > 0) {
      notices.push(
        `Note: ${drift.baseRef} changed ${unseen.join(", ")} since this worktree branched (${drift.behind} commit(s) behind). Rebase onto ${drift.baseRef} to keep conflicts small.`,
      )
    }
  }
  return notices
}
