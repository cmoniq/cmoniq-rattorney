import { git } from "../hooks/git-commands.js"
import { cloneTaskDelivery, isFullCommitSha, type TaskDelivery } from "../core/task-delivery.js"
import { resolveShortTaskId, shortTaskHash } from "../core/task-short-id.js"
import { nowIso } from "../core/work-clock.js"
import { isClaimActive, type Task } from "../core/work-model.js"
import { writeTask } from "../core/work-store.js"
import type { Store, StoredDoc } from "../store/types.js"
import { extractCommitTaskShortIds, resolveLandSessionId } from "./land-open-tasks.js"
import type { LandOptions } from "./land-options.js"
import type { LandResult } from "./land-result.js"

/**
 * Post-rebase landed-commit extraction, task delivery recording (`SRQ-RAT-205`), and isolated
 * pinned-head validation (`SRQ-RAT-206`).
 */

/** Return all commit SHAs in `baseSha..headSha` in oldest-first order (empty if identical). */
export function readPostRebaseLandedCommits(
  repoRoot: string,
  baseSha: string,
  headSha: string,
): string[] {
  if (!baseSha || !headSha || baseSha === headSha) return []
  return git(repoRoot, ["rev-list", "--reverse", `${baseSha}..${headSha}`])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

/**
 * Verify isolated-mode and pinned-head preconditions (`SRQ-RAT-206`) before touching refs or hooks.
 */
export function validatePinnedHeadOptions(
  options: Pick<LandOptions, "repoRoot" | "isolatedNoHooks" | "expectHead">,
): string[] {
  const problems: string[] = []
  if (options.isolatedNoHooks) {
    if (!options.expectHead || !isFullCommitSha(options.expectHead)) {
      problems.push(
        "isolated hookless landing (--isolated-no-hooks) requires --expect-head <sha> with a full commit SHA.\n" +
          "The way out: pass the verified pinned HEAD SHA explicitly:\n" +
          "  rattorney land --isolated-no-hooks --expect-head $(git rev-parse HEAD)",
      )
      return problems
    }
  } else if (options.expectHead !== undefined && !isFullCommitSha(options.expectHead)) {
    problems.push(`--expect-head must be a full commit SHA, got ${JSON.stringify(options.expectHead)}.`)
    return problems
  }
  if (options.expectHead) {
    const actualHead = git(options.repoRoot, ["rev-parse", "HEAD"]).trim()
    if (actualHead !== options.expectHead) {
      problems.push(
        `HEAD (${actualHead}) does not match expected pinned SHA --expect-head (${options.expectHead}); nothing was pushed.\n` +
          "The way out: re-verify the worktree at its current HEAD and pass that exact SHA to --expect-head.",
      )
    }
  }
  return problems
}

/** Verify `upstream` has not moved ahead of `HEAD` in isolated mode (returns error or undefined). */
export function isolatedMovedBaseError(
  repoRoot: string,
  upstream: string,
  expectHead: string | undefined,
): string | undefined {
  const upstreamSha = git(repoRoot, ["rev-parse", upstream]).trim()
  const mergeBase = git(repoRoot, ["merge-base", upstream, "HEAD"]).trim()
  if (mergeBase === upstreamSha) return undefined
  return (
    `the base branch ${upstream} moved (${upstreamSha}) ahead of pinned HEAD ${expectHead}; ` +
    "isolated landing refuses to silently re-rebase.\n" +
    "The way out: rebase and re-verify in the isolated worktree, then pass the new HEAD to --expect-head."
  )
}

/** Read `(sha, subject)` pairs oldest-first for every commit landed in `baseSha..landedSha`. */
function readLandedCommitEntries(
  gitRoot: string,
  result: Pick<LandResult, "baseSha" | "landedSha" | "landedCommits">,
): Array<{ readonly sha: string; readonly subject: string }> {
  if (result.landedCommits.length === 0) return []
  const out: Array<{ readonly sha: string; readonly subject: string }> = []
  for (const sha of result.landedCommits) {
    try {
      const subject = git(gitRoot, ["log", "-1", "--format=%s", sha]).trim()
      out.push({ sha, subject })
    } catch {
      out.push({ sha, subject: "" })
    }
  }
  return out
}

/**
 * Record ordered post-rebase `landedCommits` alongside `landedSha` on every task matched by
 * `{t-xxxxxx}` commit tags or active claim on the landing branch/session (`SRQ-RAT-205`).
 */
export async function recordLandedCommitsOnTasks(params: {
  readonly store: Store
  readonly gitRoot: string
  readonly result: Pick<LandResult, "baseSha" | "landedSha" | "landedCommits" | "commits">
  readonly branch: string
  readonly worktreePath: string
  readonly sessionId?: string
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date
}): Promise<string[]> {
  if (params.result.landedCommits.length === 0 || !params.result.landedSha) return []
  const entries = readLandedCommitEntries(params.gitRoot, params.result)
  const effectiveSession = resolveLandSessionId(params.sessionId, params.branch, params.env)

  const taggedEntries = entries.map((entry) => ({
    sha: entry.sha,
    shortIds: extractCommitTaskShortIds([entry.subject]),
  }))
  const hasAnyTag = taggedEntries.some((entry) => entry.shortIds.length > 0)
  if (!hasAnyTag && !effectiveSession) return []

  // Map each referenced task ID to the exact subset of landed commits (oldest first) tagged with it.
  // Avoid unfiltered full-table `listTasks()` scans (which time out on large remote boards): resolve
  // `{t-xxxxxx}` tags via key-only `listTaskIds()` + `listTasks({ ids })`, and fall back to an
  // indexed `claimSession` query when commits carry no task tag.
  const commitsByTask = new Map<string, string[]>()
  const byId = new Map<string, StoredDoc<Task>>()

  if (hasAnyTag) {
    try {
      if (params.store.listTaskIds) {
        const allIds = await params.store.listTaskIds()
        const resolvedByShort = new Map<string, string>()
        for (const entry of taggedEntries) {
          for (const shortId of entry.shortIds) {
            let matchedId = resolvedByShort.get(shortId)
            if (matchedId === undefined) {
              const hex = shortId.trim().slice(2)
              const matches = allIds.filter((id) => shortTaskHash(id).startsWith(hex))
              if (matches.length !== 1) continue
              matchedId = matches[0]!
              resolvedByShort.set(shortId, matchedId)
            }
            const bucket = commitsByTask.get(matchedId) ?? []
            if (!bucket.includes(entry.sha)) bucket.push(entry.sha)
            commitsByTask.set(matchedId, bucket)
          }
        }
        if (commitsByTask.size > 0) {
          const docs = await params.store.listTasks({ ids: [...commitsByTask.keys()] })
          for (const doc of docs) byId.set(doc.value.id, doc)
        }
      } else {
        const docs = await params.store.listTasks()
        const allTasks = docs.map((doc) => doc.value)
        for (const doc of docs) byId.set(doc.value.id, doc)
        for (const entry of taggedEntries) {
          for (const shortId of entry.shortIds) {
            const resolved = resolveShortTaskId(allTasks, shortId)
            if (!resolved.ok || !resolved.id) continue
            const bucket = commitsByTask.get(resolved.id) ?? []
            if (!bucket.includes(entry.sha)) bucket.push(entry.sha)
            commitsByTask.set(resolved.id, bucket)
          }
        }
      }
    } catch {
      return []
    }
  }

  // Fallback when commits carried no `{t-...}` tag (or none resolved): attach all landed commits to
  // actively claimed tasks matching the landed branch (or sole active claim of the landing session).
  if (commitsByTask.size === 0 && effectiveSession) {
    let claimDocs: StoredDoc<Task>[]
    try {
      claimDocs = await params.store.listTasks({ claimSession: effectiveSession })
    } catch {
      return []
    }
    const nowMs = (params.now ?? new Date()).getTime()
    const sessionClaims = claimDocs
      .map((doc) => {
        byId.set(doc.value.id, doc)
        return doc.value
      })
      .filter(
        (task) =>
          (task.status === "open" || task.status === "ongoing") &&
          task.claim?.sessionId === effectiveSession &&
          (task.status === "ongoing" || isClaimActive(task.claim, nowMs)),
      )
    const branchMatched = sessionClaims.filter((task) => task.claim?.branch === params.branch)
    const targets = branchMatched.length > 0 ? branchMatched : sessionClaims.length === 1 ? sessionClaims : []
    for (const task of targets) {
      commitsByTask.set(task.id, [...params.result.landedCommits])
    }
  }

  const updatedIds: string[] = []
  const stamp = nowIso(params.now)
  const fallbackHead =
    params.result.commits.length > 0
      ? params.result.commits[params.result.commits.length - 1]
      : params.result.landedSha

  for (const [taskId, taskCommits] of commitsByTask.entries()) {
    const stored = byId.get(taskId)
    if (!stored || taskCommits.length === 0) continue
    const task = stored.value
    const prev = task.delivery
    const landedSha = taskCommits[taskCommits.length - 1]!
    const nextDelivery: TaskDelivery = {
      ...(prev ? cloneTaskDelivery(prev) : {}),
      next: prev?.next === "activate" ? "activate" : "close",
      branch: prev?.branch || params.branch,
      worktree: prev?.worktree || params.worktreePath,
      headSha: prev?.headSha || fallbackHead || landedSha,
      landedSha,
      landedCommits: [...taskCommits],
      ...(prev ? {} : { recordedBy: "land" as const }),
    }
    const next: Task = { ...task, delivery: nextDelivery, updatedAt: stamp }
    try {
      const saved = await writeTask(params.store, next, stored.rev, {
        before: task,
        sessionId: effectiveSession,
      })
      if (saved.ok) updatedIds.push(taskId)
    } catch {
      // Post-land task delivery recording must not obscure a completed push.
    }
  }
  return updatedIds
}
