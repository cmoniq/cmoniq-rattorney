import { spawnSync } from "node:child_process"
import { deliveryBlocker, replacementBlocker, taskRepo } from "./task-revision.js"
import { deriveShortTaskId } from "./task-short-id.js"
import type { Task } from "./work-model.js"

/** Session branches can outlive a claim, and the task's commit list can be empty. */
export function landingBlocker(task: Task): string | undefined {
  const pending = deliveryBlocker(task)
  if (pending) return pending
  const cwd = taskRepo(task)
  const run = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10000 })
  const base = "refs/heads/main"
  const probe = run("rev-parse", "--verify", "--quiet", base)
  if (probe.status === 1 || probe.stderr?.includes("not a git repository"))
    return task.supersededAttempts?.length ? "Cannot confirm replacement commits without main." : undefined
  const id = deriveShortTaskId(task.id)
  const failure = `Cannot verify the landing of ${id} on main in ${cwd}.`
  if (probe.status !== 0) return failure
  const main = probe.stdout.trim()
  const tagged = run("log", "--format=%H", "--fixed-strings", "--grep={" + id + "}",
    "--branches", "HEAD", "--not", main, "--")
  if (tagged.status !== 0) return failure
  const commits = new Set(tagged.stdout.split("\n").filter(Boolean))
  for (const ref of task.commits) {
    if (!/^[0-9a-f]{7,64}$/i.test(ref)) continue
    const local = run("rev-parse", "--verify", "--quiet", ref + "^{commit}")
    if (local.status === 0) commits.add(local.stdout.trim())
    else if (local.status !== 1) return failure
  }
  for (const sha of commits) {
    const pair = task.supersededAttempts?.find(p => p.commit === sha)
    if (pair && !replacementBlocker(task, pair)) continue
    // Compare the named patch even when a rebase changed its hash.
    const result = run("-c", "core.abbrev=no", "cherry", main, sha)
    if (result.status !== 0) return failure
    if (result.stdout.split("\n").includes("+ " + sha)) {
      return `Land ${sha.slice(0, 12)} on main before completing ${id}.`
    }
  }
}
