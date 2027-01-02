import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { git } from "../hooks/git-commands.js"

/**
 * Snapshot readers for multi-worktree sweeps.
 *
 * Reads repo refs, per-worktree gitdirs, and Linux `/proc/<pid>/cwd` entries once per sweep
 * instead of spawning repeated `git rev-parse` / `git show-ref` subprocesses per worktree.
 */

/** The unified ref namespace of a landed branch. */
export const LANDED_REF = "refs/landed"

/** One landed mark ref and the commit SHA it points to. */
export interface LandedMarkRef {
  readonly ref: string
  readonly target: string
}

/** Snapshot of base branch tips and landed marks read in one `git for-each-ref` call. */
export interface RepoRefSnapshot {
  readonly mainSha: string | undefined
  readonly originMainSha: string | undefined
  /** Landed mark refs keyed by branch name (`<branch>` -> list of `{ ref, target }`). */
  readonly landedByBranch: ReadonlyMap<string, readonly LandedMarkRef[]>
}

/** Parse `git for-each-ref --format="%(refname) %(objectname)"` output for base tips and landed marks. */
export function parseRepoRefSnapshot(raw: string): RepoRefSnapshot {
  let mainSha: string | undefined
  let originMainSha: string | undefined
  const landedByBranch = new Map<string, LandedMarkRef[]>()
  const landedPrefix = `${LANDED_REF}/`
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const space = trimmed.indexOf(" ")
    if (space <= 0) continue
    const ref = trimmed.slice(0, space)
    const sha = trimmed.slice(space + 1).trim()
    if (ref === "refs/heads/main") {
      mainSha = sha
    } else if (ref === "refs/remotes/origin/main") {
      originMainSha = sha
    } else if (ref.startsWith(landedPrefix)) {
      const rest = ref.slice(landedPrefix.length)
      const lastSlash = rest.lastIndexOf("/")
      if (lastSlash <= 0) continue
      const branch = rest.slice(0, lastSlash)
      const list = landedByBranch.get(branch)
      if (list) list.push({ ref, target: sha })
      else landedByBranch.set(branch, [{ ref, target: sha }])
    }
  }
  return { mainSha, originMainSha, landedByBranch }
}

/** Read base branch tips and `refs/landed/*` marks once so worktree sweeps avoid repeated `show-ref` calls. */
export function readRepoRefSnapshot(repoRoot: string): RepoRefSnapshot {
  try {
    return parseRepoRefSnapshot(
      git(repoRoot, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads/main",
        "refs/remotes/origin/main",
        LANDED_REF,
      ]),
    )
  } catch {
    return { mainSha: undefined, originMainSha: undefined, landedByBranch: new Map() }
  }
}

/** Resolve a checkout's per-worktree gitdir from `.git` directly, avoiding `git rev-parse` spawns. */
export function resolveWorktreeGitDir(worktreePath: string): string | undefined {
  const dotGit = join(worktreePath, ".git")
  try {
    const stat = statSync(dotGit)
    if (stat.isDirectory()) return dotGit
    if (!stat.isFile()) return undefined
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))
    if (!match?.[1]) return undefined
    const resolved = resolve(worktreePath, match[1].trim())
    return existsSync(resolved) ? resolved : undefined
  } catch {
    return undefined
  }
}

/** Snapshot readable `/proc/<pid>/cwd` entries once so multi-worktree sweeps do one `/proc` scan. */
function snapshotLinuxProcessCwds(): readonly { readonly pid: string; readonly cwd: string }[] {
  if (process.platform !== "linux" || !existsSync("/proc")) return []
  let entries: string[]
  try {
    entries = readdirSync("/proc")
  } catch {
    return []
  }
  const cwds: { readonly pid: string; readonly cwd: string }[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      cwds.push({ pid: entry, cwd: readlinkSync(`/proc/${entry}/cwd`) })
    } catch {
      // Processes of other users or exited PIDs cannot be read.
    }
  }
  return cwds
}

/** Create a reusable worktree process matcher backed by one `/proc` snapshot. */
export function createProcessInsideWorktreeFinder(): (worktreePath: string) => string | undefined {
  const snapshot = snapshotLinuxProcessCwds()
  return (worktreePath: string): string | undefined => {
    const target = resolve(worktreePath)
    const prefix = `${target}/`
    return snapshot.find(({ cwd }) => cwd === target || cwd.startsWith(prefix))?.pid
  }
}
