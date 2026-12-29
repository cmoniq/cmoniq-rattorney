import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { deriveShortTaskId } from "./task-short-id.js"
import type { Task } from "./work-model.js"

export interface SupersededAttempt {
  commit: string
  replacement: string
  reason: string
  sessionId: string
  at: string
}

function git(cwd: string, ...args: string[]): string | undefined {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10000 })
  return result.status === 0 ? result.stdout.trim() : undefined
}

/** Refs that count as landed main: local main and origin/main when tracked. */
export const MAIN_REFS = ["refs/heads/main", "refs/remotes/origin/main"] as const

function isOnMain(cwd: string, revision: string): boolean {
  return MAIN_REFS.some((ref) => git(cwd, "merge-base", "--is-ancestor", revision, ref) === "")
}

export function taskRepo(task: Task): string {
  return [task.claim?.worktree, task.worktree, task.delivery?.worktree].find(path => path && existsSync(path)) ?? process.cwd()
}

function fullCommit(cwd: string, sha: string): boolean {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) && git(cwd, "rev-parse", "--verify", sha + "^{commit}") === sha
}

/** A pass is about the clean code observed at verification, never a later HEAD. */
export function verifiedRevision(task: Task, explicit?: string): string | undefined {
  const d = task.delivery
  if (!d && !explicit) return
  const cwd = taskRepo(task)
  if (d && !d.landedSha) {
    if (cwd !== d.worktree || git(cwd, "branch", "--show-current") !== d.branch ||
        git(cwd, "--no-optional-locks", "status", "--porcelain") !== "") return
    const head = git(cwd, "rev-parse", "HEAD")
    return !explicit || explicit === head ? head : undefined
  }
  const revision = d?.landedSha ?? explicit
  if (!revision || (explicit && explicit !== revision) || !fullCommit(cwd, revision)) return
  return isOnMain(cwd, revision) ? revision : undefined
}

/** The largest diff the patch comparison reads: a patch above it counts as changed. */
const MAX_PATCH_BYTES = 64 * 1024 * 1024

/** The stable patch ID of the changes between two commits, or undefined when there are none. */
function patchIdOf(cwd: string, from: string, to: string): string | undefined {
  const diff = spawnSync("git", ["diff", from, to, "--"], { cwd, encoding: "utf8", timeout: 10000, maxBuffer: MAX_PATCH_BYTES })
  if (diff.status !== 0 || !diff.stdout) return
  const id = spawnSync("git", ["patch-id", "--stable"], { cwd, input: diff.stdout, encoding: "utf8", timeout: 10000 })
  return id.status === 0 ? id.stdout.split(" ")[0] || undefined : undefined
}

/**
 * Whether the landed commit carries the verified changes unchanged: the rebase of the landing
 * moved the commits of the verified head onto a newer main, and only the changes of main came in.
 */
function carriesSamePatch(cwd: string, headSha: string, landedSha: string): boolean {
  const base = git(cwd, "merge-base", headSha, landedSha)
  const count = base === undefined ? undefined : Number(git(cwd, "rev-list", "--count", `${base}..${headSha}`))
  if (base === undefined || count === undefined || !Number.isInteger(count) || count < 1) return false
  const landedBase = git(cwd, "rev-parse", "--verify", `${landedSha}~${count}^{commit}`)
  if (landedBase === undefined) return false
  const verified = patchIdOf(cwd, base, headSha)
  return verified !== undefined && verified === patchIdOf(cwd, landedBase, landedSha)
}

/**
 * A pass counts for the landed revision when it names that revision, or when it names the
 * verified head and the landing changed nothing of the verified changes - a hash-only rewrite,
 * or a rebase onto a newer main that carries the same patch.
 */
export function deliveryBlocker(task: Task): string | undefined {
  const d = task.delivery
  if (!d) return
  // Post-land/PR-merge delivery records capture landedCommits for veto/audit without requiring
  // pre-land revision-pinned verification checkpoints or a local git checkout on remote servers.
  if (d.recordedBy === "land" || d.recordedBy === "pr-merge" || d.mergedPr !== undefined) {
    if (d.next !== "close" || !d.landedSha) {
      return "Complete delivery and confirm the landed revision on main before closing."
    }
    return undefined
  }
  if (d.next !== "close" || !d.landedSha || !d.headSha || verifiedRevision(task) !== d.landedSha)
    return "Complete delivery and confirm the landed revision on main before closing."
  const cwd = taskRepo(task)
  const sameChanges = fullCommit(cwd, d.headSha) && (
    git(cwd, "diff", "--quiet", d.headSha, d.landedSha, "--") === "" || carriesSamePatch(cwd, d.headSha, d.landedSha))
  for (const item of task.verification) {
    if (d.recordedBy === "land" && item.revision === undefined) continue
    if (item.status === "passed" && item.revision !== d.landedSha && !(sameChanges && item.revision === d.headSha))
      return `Verify "${item.check}" again at ${d.landedSha} before closing.`
  }
}

/** Only an explicitly reviewed pair of task-tagged commits can retire a divergent patch. */
export function replacementBlocker(task: Task, pair: SupersededAttempt): string | undefined {
  const cwd = taskRepo(task)
  const tag = "{" + deriveShortTaskId(task.id) + "}"
  if (!pair.reason.trim() || !pair.sessionId || pair.commit === pair.replacement)
    return "Name two different commits, the reviewing session and the reason."
  for (const sha of [pair.commit, pair.replacement]) {
    if (!fullCommit(cwd, sha) || !git(cwd, "show", "-s", "--format=%s", sha)?.includes(tag))
      return `Both full commit IDs must name commits tagged ${tag}.`
  }
  if (!isOnMain(cwd, pair.replacement))
    return "The replacement must be on main."
  if (!task.verification.length || task.verification.some(v => v.status !== "passed" || v.revision !== pair.replacement))
    return "Every check must pass at the replacement revision."
}
