import { existsSync } from "node:fs"
import { join } from "node:path"
import { gitDir } from "../hooks/git-checkout.js"
import { git } from "../hooks/git-commands.js"
import { checkWorktreeRootStore } from "../worktree/root-store.js"
import {
  wayOutInWorktreeOfBranch,
  wayOutOfDirtyWorktree,
  wayOutOfIndexLock,
  wayOutOfMergeCommits,
} from "./land-way-out.js"

/**
 * The checks that run before a branch is landed.
 *
 * A landing moves the work of a branch into the base branch. It runs in a linked worktree
 * that carries no change and no merge commit, so that the result of the landing is the
 * branch itself and nothing else.
 *
 * Every reason why the landing may not run names the command that resolves it (SRQ-RAT-168).
 */

/** What the checks of a landing need to know. */
export interface LandPreflightOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The primary checkout holding shared workspace configuration and stores, when known. */
  readonly primaryRoot?: string
  /** The branch that is landed. */
  readonly branch: string
  /** The branch the work lands in. */
  readonly base: string
  /** The ref the branch is rebased onto, the remote base or the local one. */
  readonly upstream: string
  /** Whether the checkout holds the primary checkout of the repository. */
  readonly isPrimaryCheckout: boolean
}

/** What the checks of a landing found. */
export interface LandPreflightResult {
  /** The reasons why the landing may not run. The empty list means it may. */
  readonly problems: readonly string[]
  /** The commits that the landing would carry, oldest first. */
  readonly commits: readonly string[]
}

/**
 * Check that a branch may be landed.
 *
 * The answer names every reason why it may not - the checks do not stop at the first one, so
 * that a session learns all of them in one run.
 */
export function checkLandPreflight(options: LandPreflightOptions): LandPreflightResult {
  const problems: string[] = []
  if (options.isPrimaryCheckout) {
    problems.push(
      `the landing runs in a linked worktree; ${options.repoRoot} is the primary checkout of the repository\n${wayOutInWorktreeOfBranch()}`,
    )
  } else {
    const missingRootStore = checkWorktreeRootStore({
      primaryRoot: options.primaryRoot ?? options.repoRoot,
      worktreeRoot: options.repoRoot,
    })
    if (missingRootStore !== undefined) problems.push(missingRootStore)
  }
  if (options.branch === options.base) {
    problems.push(
      `the branch ${options.branch} is the base branch; there is nothing to land\n${wayOutInWorktreeOfBranch()}`,
    )
  }
  try {
    const lockPath = join(gitDir(options.repoRoot), "index.lock")
    if (existsSync(lockPath)) {
      problems.push(`a git index lock exists in this worktree: ${lockPath}\n${wayOutOfIndexLock(lockPath)}`)
    }
  } catch {
    // Non-git fixture or unreadable gitDir is handled by subsequent git checks.
  }
  const changes = git(options.repoRoot, ["--no-optional-locks", "status", "--porcelain"]).trim()
  if (changes !== "") {
    problems.push(`the working tree carries a change:\n${changes}\n${wayOutOfDirtyWorktree()}`)
  }
  const merges = git(options.repoRoot, ["rev-list", "--merges", `${options.upstream}..${options.branch}`])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  if (merges.length > 0) {
    problems.push(
      `the branch carries ${merges.length} merge commit(s): ${merges.join(", ")}\n${wayOutOfMergeCommits(options.upstream)}`,
    )
  }
  const commits = git(options.repoRoot, ["rev-list", "--reverse", `${options.upstream}..${options.branch}`])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  return { problems, commits }
}

/**
 * Read-only upstream check run before `land.before` without touching shared refs or holding
 * `rattorney-land.lock`. Probes configured remotes via `ls-remote` so unreachable remotes fail
 * immediately instead of running slow `before` hooks first.
 */
export function probeUnlockedUpstream(
  repoRoot: string,
  remote: string,
  base: string,
): { readonly ok: true; readonly upstream: string; readonly hasLocalRef: boolean } | { readonly ok: false; readonly message: string } {
  if (remote === "") {
    try {
      git(repoRoot, ["rev-parse", "--verify", base])
      return { ok: true, upstream: base, hasLocalRef: true }
    } catch (cause) {
      return { ok: false, message: (cause as Error).message }
    }
  }
  try {
    git(repoRoot, ["ls-remote", "--exit-code", remote, `refs/heads/${base}`])
  } catch (cause) {
    return { ok: false, message: (cause as Error).message }
  }
  const ref = `${remote}/${base}`
  try {
    git(repoRoot, ["rev-parse", "--verify", ref])
    return { ok: true, upstream: ref, hasLocalRef: true }
  } catch {
    return { ok: true, upstream: ref, hasLocalRef: false }
  }
}
