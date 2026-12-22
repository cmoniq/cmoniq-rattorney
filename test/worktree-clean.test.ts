import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli/main.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { MemoryStore } from "../src/store/memory.js"
import { cleanWorktrees } from "../src/worktree/clean-worktrees.js"

/** Proves t-60ea69 / TST-RAT-152 / TST-HRN-040: unified safe worktree cleanup and sandbox prune guard. */

function initRepo(t: test.TestContext): { root: string; repo: string; git: (args: string[], cwd?: string) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-clean-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "clean@test"])
  git(["config", "user.name", "Clean Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "init\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  return { root, repo, git }
}

test("cleanWorktrees reclaims untouched session/* and empty taskybara-* worktrees once past age threshold", (t) => {
  const { repo, git } = initRepo(t)
  const untouched = join(repo, ".worktrees", "s-untouched")
  const taskybara = join(repo, ".worktrees", "taskybara-t-abc123-1")
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  git(["worktree", "add", "-q", "-b", "session/s-untouched", untouched])
  git(["worktree", "add", "-q", "-b", "session/taskybara-t-abc123-1", taskybara])

  // Younger than 1 hour: both are kept.
  const tooYoung = cleanWorktrees({
    repoRoot: repo,
    apply: false,
    isClaimed: () => false,
    untouchedMinAgeMs: 3_600_000,
    findProcessInside: () => undefined,
  })
  assert.equal(tooYoung.entries.length, 2)
  assert.ok(tooYoung.entries.every((e) => e.reason.includes("younger than")))

  // Past age threshold: dry run classifies without removing; apply removes both and their branches.
  const futureNow = Date.now() + 7_200_000
  const dry = cleanWorktrees({
    repoRoot: repo,
    apply: false,
    isClaimed: () => false,
    nowMs: futureNow,
    findProcessInside: () => undefined,
  })
  assert.equal(dry.entries.find((e) => e.path === untouched)?.category, "untouched")
  assert.equal(dry.entries.find((e) => e.path === taskybara)?.category, "empty-taskybara")
  assert.equal(existsSync(untouched), true)

  const applied = cleanWorktrees({
    repoRoot: repo,
    apply: true,
    isClaimed: () => false,
    nowMs: futureNow,
    findProcessInside: () => undefined,
  })
  assert.deepEqual([...applied.removed].sort(), [untouched, taskybara].sort())
  assert.equal(existsSync(untouched), false)
  assert.equal(existsSync(taskybara), false)
  assert.equal(git(["branch", "--list", "session/s-untouched"]).trim(), "")
  assert.equal(git(["branch", "--list", "session/taskybara-t-abc123-1"]).trim(), "")
})

test("cleanWorktrees protects dirty, ahead, locked, active-process, current, and sandbox-hidden worktrees", (t) => {
  const { repo, root, git } = initRepo(t)
  const dirty = join(repo, ".worktrees", "dirty")
  const ahead = join(repo, ".worktrees", "ahead")
  const locked = join(repo, ".worktrees", "locked")
  const busy = join(repo, ".worktrees", "busy")
  const current = join(repo, ".worktrees", "current")
  const hidden = join(root, "repo.hidden")
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  for (const [path, branch] of [
    [dirty, "session/dirty"],
    [ahead, "session/ahead"],
    [locked, "session/locked"],
    [busy, "session/busy"],
    [current, "session/current"],
    [hidden, "session/hidden"],
  ] as const) {
    git(["worktree", "add", "-q", "-b", branch, path])
  }
  writeFileSync(join(dirty, "wip.txt"), "uncommitted\n")
  writeFileSync(join(ahead, "committed.txt"), "ahead\n")
  git(["add", "committed.txt"], ahead)
  git(["commit", "-q", "-m", "unlanded"], ahead)
  git(["worktree", "lock", locked])
  rmSync(hidden, { recursive: true, force: true })

  const result = cleanWorktrees({
    repoRoot: repo,
    apply: true,
    isClaimed: () => false,
    untouchedMinAgeMs: 0,
    currentWorktree: current,
    findProcessInside: (path) => (path === busy ? "4242" : undefined),
    canVerifyParent: (path) => (path === hidden ? false : true),
  })

  assert.deepEqual(result.removed, [])
  const byPath = new Map(result.entries.map((e) => [e.path, e.reason]))
  assert.match(byPath.get(dirty) ?? "", /carries a change/)
  assert.match(byPath.get(ahead) ?? "", /no landing/)
  assert.match(byPath.get(locked) ?? "", /locked/)
  assert.match(byPath.get(busy) ?? "", /process 4242/)
  assert.match(byPath.get(current) ?? "", /command runs in/)
  assert.match(byPath.get(hidden) ?? "", /sandbox/)
  // Sandbox-hidden worktree's git metadata stays completely intact.
  assert.equal(existsSync(join(repo, ".git", "worktrees", "repo.hidden")), true)
})

test("CLI worktree clean supports --untouched-age, --path scoping, and rejects invalid age values", async (t) => {
  const { repo, git } = initRepo(t)
  const targetA = join(repo, ".worktrees", "target-a")
  const targetB = join(repo, ".worktrees", "target-b")
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  git(["worktree", "add", "-q", "-b", "session/target-a", targetA])
  git(["worktree", "add", "-q", "-b", "session/target-b", targetB])

  const store = new MemoryStore()
  const before = process.cwd()
  process.chdir(repo)
  try {
    assert.equal(await runCli(["worktree", "clean", "--untouched-age", "nope"], store), 2)
    assert.equal(
      await runCli(["worktree", "clean", "--apply", "--untouched-age", "0", "--path", targetA, "--json"], store),
      0,
    )
  } finally {
    process.chdir(before)
  }
  assert.equal(existsSync(targetA), false, "--path targetA was removed")
  assert.equal(existsSync(targetB), true, "non-targeted targetB stays intact")
})

test("SRQ-RAT-152: cleanWorktrees reclaims merged-in-base (ancestor and patch-equivalent) while protecting genuine + commits", (t) => {
  const { repo, git } = initRepo(t)
  mkdirSync(join(repo, ".worktrees"), { recursive: true })

  // 1. Clean session worktree with a commit merged into main without any refs/landed/* mark (ancestor of main).
  const ancestorWt = join(repo, ".worktrees", "merged-ancestor")
  git(["worktree", "add", "-q", "-b", "session/merged-ancestor", ancestorWt])
  writeFileSync(join(ancestorWt, "anc.txt"), "ancestor work\n")
  git(["add", "anc.txt"], ancestorWt)
  git(["commit", "-q", "-m", "anc commit"], ancestorWt)
  git(["merge", "--ff-only", "session/merged-ancestor"])

  // 2. Clean session worktree whose commit was cherry-picked onto main (different SHA, identical patch-ID -> zero `+` in git cherry).
  const patchWt = join(repo, ".worktrees", "merged-patch")
  git(["worktree", "add", "-q", "-b", "session/merged-patch", patchWt])
  writeFileSync(join(patchWt, "patch.txt"), "rebased work\n")
  git(["add", "patch.txt"], patchWt)
  git(["commit", "-q", "-m", "patch commit"], patchWt)
  // Advance main with another commit first so cherry-pick produces a distinct SHA.
  writeFileSync(join(repo, "main-step.txt"), "main moved\n")
  git(["add", "main-step.txt"])
  git(["commit", "-q", "-m", "main moved"])
  git(["cherry-pick", "session/merged-patch"])

  // 3. Clean session worktree with a genuinely unmerged commit (+ in git cherry).
  const unmergedWt = join(repo, ".worktrees", "genuinely-unmerged")
  git(["worktree", "add", "-q", "-b", "session/genuinely-unmerged", unmergedWt])
  writeFileSync(join(unmergedWt, "wip.txt"), "real unmerged work\n")
  git(["add", "wip.txt"], unmergedWt)
  git(["commit", "-q", "-m", "real unmerged"], unmergedWt)

  const futureNow = Date.now() + 8 * 3_600_000
  const dry = cleanWorktrees({
    repoRoot: repo,
    apply: false,
    isClaimed: () => false,
    nowMs: futureNow,
    findProcessInside: () => undefined,
  })
  assert.equal(dry.entries.find((e) => e.path === ancestorWt)?.category, "merged-in-base")
  assert.equal(dry.entries.find((e) => e.path === patchWt)?.category, "merged-in-base")
  assert.equal(dry.entries.find((e) => e.path === unmergedWt)?.category, undefined)
  assert.equal(dry.needsAttention.length, 1)
  assert.equal(dry.needsAttention[0]?.path, unmergedWt)
  assert.equal(dry.needsAttention[0]?.kind, "stale-unlanded")

  const applied = cleanWorktrees({
    repoRoot: repo,
    apply: true,
    isClaimed: () => false,
    nowMs: futureNow,
    findProcessInside: () => undefined,
  })
  assert.deepEqual([...applied.removed].sort(), [ancestorWt, patchWt].sort())
  assert.equal(existsSync(unmergedWt), true, "genuinely unmerged worktree stays protected")
})

test("SRQ-RAT-152: fast-forward base refresh does not reset untouched age, and --fail-on-attention reports stale dirty worktrees", async (t) => {
  const { repo, git } = initRepo(t)
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  const refreshedWt = join(repo, ".worktrees", "ff-refreshed")
  git(["worktree", "add", "-q", "-b", "session/ff-refreshed", refreshedWt])

  // Advance main and fast-forward refresh the untouched worktree at a later timestamp.
  writeFileSync(join(repo, "later.txt"), "later\n")
  git(["add", "later.txt"])
  git(["commit", "-q", "-m", "advance main"])
  git(["merge", "--ff-only", "main"], refreshedWt)

  // Add a dirty worktree and verify --fail-on-attention exits 1 once past --attention-age.
  const dirtyWt = join(repo, ".worktrees", "stale-dirty")
  git(["worktree", "add", "-q", "-b", "session/stale-dirty", dirtyWt])
  writeFileSync(join(dirtyWt, "draft.txt"), "unsaved\n")

  const store = new MemoryStore()
  const before = process.cwd()
  process.chdir(repo)
  try {
    assert.equal(await runCli(["worktree", "clean", "--attention-age", "bad"], store), 2)
    // Attention threshold 0s triggers non-zero exit with --fail-on-attention on dirty worktree.
    assert.equal(
      await runCli(["worktree", "clean", "--attention-age", "0", "--fail-on-attention", "--json"], store),
      1,
    )
    // Without --fail-on-attention, exit code stays 0.
    assert.equal(await runCli(["worktree", "clean", "--attention-age", "0", "--json"], store), 0)
  } finally {
    process.chdir(before)
  }

  // With futureNow 2h after creation, untouched worktree is reclaimed even after FF refresh.
  const futureNow = Date.now() + 2 * 3_600_000
  const cleaned = cleanWorktrees({
    repoRoot: repo,
    apply: false,
    isClaimed: () => false,
    nowMs: futureNow,
    findProcessInside: () => undefined,
  })
  assert.equal(cleaned.entries.find((e) => e.path === refreshedWt)?.category, "untouched")
})

test("SRQ-RAT-152: process-pinned worktree idle past attentionMinAgeMs stays protected and surfaces as stale-process", (t) => {
  const { repo, git } = initRepo(t)
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  const pinnedWt = join(repo, ".worktrees", "pinned-daemon")
  git(["worktree", "add", "-q", "-b", "session/pinned-daemon", pinnedWt])

  const futureNow = Date.now() + 7 * 3_600_000
  const result = cleanWorktrees({
    repoRoot: repo,
    apply: true,
    isClaimed: () => false,
    nowMs: futureNow,
    findProcessInside: (path) => (path === pinnedWt ? "98765" : undefined),
  })
  assert.deepEqual(result.removed, [])
  assert.equal(existsSync(pinnedWt), true, "worktree pinned by live process must stay protected")
  assert.equal(result.needsAttention.length, 1)
  assert.equal(result.needsAttention[0]?.path, pinnedWt)
  assert.equal(result.needsAttention[0]?.kind, "stale-process")
  assert.match(result.needsAttention[0]?.reason ?? "", /process 98765/)
})
