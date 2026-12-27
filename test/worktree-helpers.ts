import { execFileSync } from "node:child_process"
import { join } from "node:path"
import {
  type WorktreeFacts,
} from "../src/index.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { cloneScratchRepo } from "./git-worktree-template.js"
/** A scratch repository with one commit on `main`. Proves TST-RAT-072, TST-RAT-073, TST-RAT-075 — the system requirements whose proof this suite carries. */
export function makeRepo(root: string, name: string): string {
  const dir = join(root, name)
  cloneScratchRepo(dir, {
    userName: "Worktree Test",
    userEmail: "worktree@test",
    readmeContent: "scratch\n",
    commitMessage: "init",
  })
  return dir
}
/** A linked worktree of the repository - on a branch of its own, or detached. */
export function makeWorktree(repo: string, root: string, name: string, branch?: string): string {
  const dir = join(root, name)
  const args = branch ? ["-b", branch] : ["--detach"]
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", ...args, dir], { env: gitEnvironment() })
  return dir
}
export const primaryFacts: WorktreeFacts = {
  repoRoot: "/repo",
  repoCommon: "/repo/.git",
  gitDir: "/repo/.git",
  branch: "main",
  isPrimaryCheckout: true,
}
export const linkedFacts: WorktreeFacts = {
  repoRoot: "/repo.wt",
  repoCommon: "/repo/.git",
  gitDir: "/repo/.git/worktrees/wt",
  branch: "feature",
  isPrimaryCheckout: false,
}
export const detachedFacts: WorktreeFacts = {
  repoRoot: "/repo.wt2",
  repoCommon: "/repo/.git",
  gitDir: "/repo/.git/worktrees/wt2",
  branch: "HEAD",
  isPrimaryCheckout: false,
}
