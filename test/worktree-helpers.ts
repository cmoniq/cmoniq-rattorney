import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  type WorktreeFacts,
} from "../src/index.js"
import { gitEnvironment } from "../src/core/git-environment.js"
/** A scratch repository with one commit on `main`. Proves TST-RAT-072, TST-RAT-073, TST-RAT-075 — the system requirements whose proof this suite carries. */
export function makeRepo(root: string, name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  // The fixture is a repository of its own: the variables that name a repository are taken
  // out of the environment, because git reads them before the directory it was given - and
  // the environment of a caller (a hook, for instance) names another repository.
  const env = gitEnvironment()
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env })
  execFileSync("git", ["-C", dir, "config", "user.email", "worktree@test"], { env })
  execFileSync("git", ["-C", dir, "config", "user.name", "Worktree Test"], { env })
  // The hooks of this machine would bootstrap the worktree - the fixtures need no bootstrap.
  execFileSync("git", ["-C", dir, "config", "core.hooksPath", "/dev/null"], { env })
  writeFileSync(join(dir, "README.md"), "scratch\n")
  execFileSync("git", ["-C", dir, "add", "-A"], { env })
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { env })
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
