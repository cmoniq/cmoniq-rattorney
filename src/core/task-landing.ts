import { spawnSync } from "node:child_process"
import { deliveryBlocker, MAIN_REFS, replacementBlocker, taskRepo } from "./task-revision.js"
import { deriveShortTaskId } from "./task-short-id.js"
import type { Task } from "./work-model.js"

/** Session branches can outlive a claim, and the task's commit list can be empty. */
export function landingBlocker(task: Task): string | undefined {
  const pending = deliveryBlocker(task)
  if (pending) return pending
  const cwd = taskRepo(task)
  const run = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10000 })
  const id = deriveShortTaskId(task.id)
  const failure = `Cannot verify the landing of ${id} on main in ${cwd}.`
  const targets: string[] = []
  for (const ref of MAIN_REFS) {
    const probe = run("rev-parse", "--verify", "--quiet", ref)
    const probeError = probe.error as NodeJS.ErrnoException | undefined
    if (probe.stderr?.includes("not a git repository") || probeError?.code === "ENOENT") {
      return task.supersededAttempts?.length ? "Cannot confirm replacement commits without main." : undefined
    }
    if (probe.status === 0) {
      const sha = probe.stdout.trim()
      if (sha && !targets.includes(sha)) targets.push(sha)
    } else if (probe.status !== 1) {
      return failure
    }
  }
  if (targets.length === 0) {
    return task.supersededAttempts?.length ? "Cannot confirm replacement commits without main." : undefined
  }
  const tagged = run("log", "--format=%H", "--fixed-strings", "--grep={" + id + "}",
    "--branches", "HEAD", "--not", ...targets, "--")
  if (tagged.status !== 0) return failure
  const liveCommits = new Set(tagged.stdout.split("\n").filter(Boolean))
  const recordedCommits = new Set<string>()
  for (const ref of task.commits) {
    if (!/^[0-9a-f]{7,64}$/i.test(ref)) continue
    const local = run("rev-parse", "--verify", "--quiet", ref + "^{commit}")
    if (local.status === 0) {
      const sha = local.stdout.trim()
      if (!liveCommits.has(sha)) recordedCommits.add(sha)
    } else if (local.status !== 1) {
      return failure
    }
  }
  const checkLanded = (sha: string): "landed" | "unlanded" | "error" => {
    // Compare the named patch even when a rebase changed its hash, against local main or origin/main.
    for (const target of targets) {
      const result = run("-c", "core.abbrev=no", "cherry", target, sha)
      if (result.status !== 0) return "error"
      if (!result.stdout.split("\n").includes("+ " + sha)) return "landed"
    }
    return "unlanded"
  }
  const isReachable = (sha: string): "reachable" | "dangling" | "error" => {
    const branches = run("for-each-ref", "--format=%(refname)", "--contains", sha, "refs/heads")
    if (branches.status !== 0) return "error"
    if (branches.stdout.trim() !== "") return "reachable"
    const head = run("merge-base", "--is-ancestor", sha, "HEAD")
    if (head.status === 0) return "reachable"
    if (head.status !== 1) return "error"
    return "dangling"
  }
  for (const sha of liveCommits) {
    const pair = task.supersededAttempts?.find(p => p.commit === sha)
    if (pair && !replacementBlocker(task, pair)) continue
    const state = checkLanded(sha)
    if (state === "error") return failure
    if (state === "unlanded") {
      return `Land ${sha.slice(0, 12)} on main before completing ${id}.`
    }
  }
  let hasLandedCommit = Boolean(task.delivery?.next === "close" && task.delivery.landedSha)
  const unlandedRecorded: string[] = []
  for (const sha of recordedCommits) {
    const pair = task.supersededAttempts?.find(p => p.commit === sha)
    if (pair && !replacementBlocker(task, pair)) continue
    const state = checkLanded(sha)
    if (state === "error") return failure
    if (state === "landed") {
      hasLandedCommit = true
      continue
    }
    if (pair) {
      return `Land ${sha.slice(0, 12)} on main before completing ${id}.`
    }
    unlandedRecorded.push(sha)
  }
  if (unlandedRecorded.length > 0 && !hasLandedCommit) {
    const landedTagged = run("log", "-n", "1", "--format=%H", "--fixed-strings", "--grep={" + id + "}",
      ...targets, "--")
    if (landedTagged.status !== 0) return failure
    hasLandedCommit = landedTagged.stdout.trim() !== ""
  }
  for (const sha of unlandedRecorded) {
    const reach = isReachable(sha)
    if (reach === "error") return failure
    // Pre-rewrite SHAs appended by post-commit before an amend/rebase stay dangling in .git/objects
    // until gc; once the task has a confirmed commit on main and nothing references the old SHA,
    // do not block completion on an un-GC'd object.
    if (reach === "dangling" && hasLandedCommit) continue
    return `Land ${sha.slice(0, 12)} on main before completing ${id}.`
  }
}
