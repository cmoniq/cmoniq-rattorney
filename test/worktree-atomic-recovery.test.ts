import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { cleanWorktrees } from "../src/worktree/clean-worktrees.js"
import {
  createSessionWorktree,
  sessionBranch,
  sessionWorktreePath,
} from "../src/worktree/create-session-worktree.js"
import { listWorktrees } from "../src/worktree/list-worktrees.js"
import {
  sweepStaleWorktreeTrash,
  WORKTREE_TRASH_DIR,
} from "../src/worktree/remove-worktree-atomically.js"

/**
 * Regression tests for t-b63e79 / SRQ-RAT-152:
 * - partial/prunable worktree recovery when `.git` is missing,
 * - atomic rename-then-prune-then-rm reclamation surviving mid-delete interruption,
 * - safe `origin/main` base selection on recreation without dragging stale local-only commits.
 */

function makeDisciplineRepo(t: test.TestContext): {
  root: string
  repo: string
  git: (args: string[], cwd?: string) => string
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-atomic-wt-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "atomic@test"])
  git(["config", "user.name", "Atomic Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }),
  )
  writeFileSync(join(repo, "README.md"), "init\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  return { root, repo, git }
}

test("createSessionWorktree recovers a partial/prunable directory missing .git instead of returning created:false", (t) => {
  const { repo, git } = makeDisciplineRepo(t)
  const session = "ses_partial"
  const first = createSessionWorktree({ repoRoot: repo, sessionId: session })
  assert.equal(first.created, true)

  // Simulate an interrupted `git worktree remove`: `.git` deleted while partial files stay on disk.
  rmSync(join(first.path, ".git"), { force: true })
  mkdirSync(join(first.path, "02_configs"), { recursive: true })
  writeFileSync(join(first.path, "02_configs", "leftover.txt"), "corpse\n")

  assert.equal(existsSync(first.path), true)
  assert.equal(existsSync(join(first.path, ".git")), false)
  assert.equal(
    listWorktrees(repo).some((w) => w.path === first.path && w.prunable === true),
    true,
    "git reports the broken directory as prunable before recovery",
  )

  const recovered = createSessionWorktree({ repoRoot: repo, sessionId: session })
  assert.equal(recovered.created, true, "broken partial directory must be recovered, not treated as existing")
  assert.equal(recovered.declared, true)
  assert.equal(recovered.path, first.path)
  assert.equal(existsSync(join(recovered.path, ".git")), true, "recovered worktree carries a real .git file")
  assert.equal(existsSync(join(recovered.path, "02_configs", "leftover.txt")), false, "corpse files are gone")
  assert.equal(git(["rev-parse", "--show-toplevel"], recovered.path).trim(), recovered.path)
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], recovered.path).trim(), sessionBranch(session))
  assert.equal(listWorktrees(repo).some((w) => w.prunable === true), false)
})

test("createSessionWorktree prunes missing prunable entries and preserves unlanded commits on recovery", (t) => {
  const { repo, git } = makeDisciplineRepo(t)

  // Case A: directory deleted on disk leaving a prunable admin entry on the session branch.
  const prunableSession = "ses_prunable_only"
  const first = createSessionWorktree({ repoRoot: repo, sessionId: prunableSession })
  rmSync(first.path, { recursive: true, force: true })
  assert.equal(listWorktrees(repo).some((w) => w.branch === first.branch && w.prunable === true), true)

  const recreated = createSessionWorktree({ repoRoot: repo, sessionId: prunableSession })
  assert.equal(recreated.created, true)
  assert.equal(existsSync(join(recreated.path, ".git")), true)
  assert.equal(listWorktrees(repo).some((w) => w.prunable === true), false)

  // Case B: partial directory missing .git, but its session branch holds an unlanded commit.
  const aheadSession = "ses_ahead_corrupt"
  const aheadWt = createSessionWorktree({ repoRoot: repo, sessionId: aheadSession })
  writeFileSync(join(aheadWt.path, "unlanded.txt"), "keep me\n")
  git(["add", "unlanded.txt"], aheadWt.path)
  git(["commit", "-q", "-m", "unlanded session commit"], aheadWt.path)
  const unlandedSha = git(["rev-parse", "HEAD"], aheadWt.path).trim()

  rmSync(join(aheadWt.path, ".git"), { force: true })
  const restored = createSessionWorktree({ repoRoot: repo, sessionId: aheadSession })
  assert.equal(restored.created, true)
  assert.equal(git(["rev-parse", "HEAD"], restored.path).trim(), unlandedSha, "unlanded commit is preserved")
  assert.equal(existsSync(join(restored.path, "unlanded.txt")), true)
})

test("recreated session worktrees start from origin/main (when available) instead of stale local-only refs", (t) => {
  const { root, repo, git } = makeDisciplineRepo(t)
  const origin = join(root, "origin.git")
  git(["init", "-q", "--bare", origin], root)
  git(["remote", "add", "origin", origin])
  git(["push", "-q", "-u", "origin", "main"])
  const originMainSha = git(["rev-parse", "origin/main"]).trim()

  // Add an unrelated local-only commit on primary `main` ahead of `origin/main`.
  writeFileSync(join(repo, "local-only.txt"), "not on origin\n")
  git(["add", "local-only.txt"])
  git(["commit", "-q", "-m", "unrelated local commit"])
  const localMainSha = git(["rev-parse", "main"]).trim()
  assert.notEqual(localMainSha, originMainSha)

  // Leave a stale zero-commit session branch pointing at the local-only commit with a broken dir.
  const session = "ses_origin_base"
  const stalePath = sessionWorktreePath(repo, session)
  git(["branch", sessionBranch(session), localMainSha])
  mkdirSync(stalePath, { recursive: true })
  writeFileSync(join(stalePath, "stale.txt"), "partial\n")

  const recreated = createSessionWorktree({ repoRoot: repo, sessionId: session })
  assert.equal(recreated.created, true)
  assert.equal(
    git(["rev-parse", "HEAD"], recreated.path).trim(),
    originMainSha,
    "recreated session worktree starts from origin/main instead of stale local-only main",
  )

  // Explicit `from` still takes precedence over `origin/main`.
  const explicit = createSessionWorktree({ repoRoot: repo, sessionId: "ses_explicit_from", from: "main" })
  assert.equal(explicit.created, true)
  assert.equal(git(["rev-parse", "HEAD"], explicit.path).trim(), localMainSha)
})

test("cleanWorktrees removes worktrees atomically (rename-then-prune-then-rm) without leaving a partial dir on mid-delete interruption", (t) => {
  const { root, repo, git } = makeDisciplineRepo(t)
  const target = createSessionWorktree({ repoRoot: repo, sessionId: "ses_atomic" })
  const hidden = join(root, "repo.hidden")
  git(["worktree", "add", "-q", "-b", "session/hidden", hidden])
  rmSync(hidden, { recursive: true, force: true })

  let capturedStaged = ""
  assert.throws(
    () =>
      cleanWorktrees({
        repoRoot: repo,
        apply: true,
        isClaimed: () => false,
        untouchedMinAgeMs: 0,
        findProcessInside: () => undefined,
        canVerifyParent: (p) => p !== hidden,
        removeStagedDir: (stagedPath) => {
          capturedStaged = stagedPath
          throw new Error("simulated SIGKILL during slow rmSync")
        },
      }),
    /simulated SIGKILL/,
  )

  // Even though rmSync was interrupted, live path, git metadata, and branch are already clean.
  assert.ok(capturedStaged.includes(join(".worktrees", WORKTREE_TRASH_DIR)), "worktree moved into .worktrees/.trash")
  assert.equal(existsSync(capturedStaged), true, "staged tree stays quarantined in .trash after interrupted rm")
  assert.equal(existsSync(target.path), false, "no partial dir remains at .worktrees/<slug>")
  assert.equal(listWorktrees(repo).some((w) => w.path === target.path), false, "no prunable worktree entry remains")
  assert.equal(git(["branch", "--list", target.branch]).trim(), "", "session branch deleted before slow rm")
  assert.equal(
    existsSync(join(repo, ".git", "worktrees", "repo.hidden")),
    true,
    "targeted admin pruning never touches unrelated sandbox-hidden worktree metadata",
  )

  // Recreating the same session succeeds immediately despite the earlier interrupted rm.
  const recreated = createSessionWorktree({ repoRoot: repo, sessionId: "ses_atomic" })
  assert.equal(recreated.created, true)
  assert.equal(existsSync(join(recreated.path, ".git")), true)

  // Dead-PID leftovers in .worktrees/.trash are swept while live-PID entries are spared.
  const trashDir = join(repo, ".worktrees", WORKTREE_TRASH_DIR)
  const deadEntry = join(trashDir, "old-99999999-1700000000000-deadbeef")
  const liveEntry = join(trashDir, `cur-${process.pid}-1700000000000-cafebabe`)
  mkdirSync(deadEntry, { recursive: true })
  mkdirSync(liveEntry, { recursive: true })
  sweepStaleWorktreeTrash(repo)
  assert.equal(existsSync(deadEntry), false, "dead-PID trash directory is swept")
  assert.equal(existsSync(liveEntry), true, "live-PID trash directory is spared")
})
