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
import { createSessionWorktree, sessionBranch, sessionWorktreePath } from "../src/worktree/create-session-worktree.js"
import { listWorktrees } from "../src/worktree/list-worktrees.js"
import { sweepStaleWorktreeTrash, WORKTREE_TRASH_DIR } from "../src/worktree/remove-worktree-atomically.js"
import { hasOperationInProgress, readRepoRefSnapshot, resolveWorktreeGitDir } from "../src/worktree/worktree-safety.js"
import { inspectWorktreeDirtyState } from "../src/worktree/worktree-state.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { refreshCleanSessionWorktree } from "../src/worktree/refresh-session-worktree.js"
import { findUnlandedSiblingOverlaps, findUpstreamFileDrift } from "../src/worktree/worktree-overlaps.js"
import { cloneScratchRepo } from "./git-worktree-template.js"

// --- worktree-clean.test.ts ---
{
/** Proves t-60ea69 / TST-RAT-152 / TST-HRN-040: unified safe worktree cleanup and sandbox prune guard. */

function initRepo(t: test.TestContext): { root: string; repo: string; git: (args: string[], cwd?: string) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-clean-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = cloneScratchRepo(join(root, "repo"), {
    userEmail: "clean@test",
    userName: "Clean Test",
    readmeContent: "init\n",
    commitMessage: "init",
  })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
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
    // Attention threshold 0s triggers non-zero exit with --fail-on-attention on dirty worktree,
    // and emits a human-readable reason and wayOut command for health checks like wotter.
    let capturedJson = ""
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      capturedJson += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      return true
    }) as typeof process.stdout.write
    let failCode = 0
    try {
      failCode = await runCli(["worktree", "clean", "--attention-age", "0", "--fail-on-attention", "--json"], store)
    } finally {
      process.stdout.write = origWrite
    }
    assert.equal(failCode, 1)
    const parsed = JSON.parse(capturedJson) as { reason?: string; wayOut?: string }
    assert.match(parsed.reason ?? "", /1 worktree needs attention: stale-dirty \(dirty, idle /)
    assert.equal(parsed.wayOut, "rattorney worktree clean")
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

test("resolveWorktreeGitDir, inspectWorktreeDirtyState, and readRepoRefSnapshot match linked worktree state", (t) => {
  const { repo, git } = initRepo(t)
  const wt = join(repo, ".worktrees", "s-fast")
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  git(["worktree", "add", "-q", "-b", "session/s-fast", wt])

  const gitDir = resolveWorktreeGitDir(wt)
  assert.ok(gitDir && gitDir.endsWith("/.git/worktrees/s-fast"), `unexpected gitdir: ${gitDir}`)
  assert.equal(hasOperationInProgress(wt), false)
  assert.equal(inspectWorktreeDirtyState(wt).dirty, false)

  writeFileSync(join(gitDir, "MERGE_HEAD"), "deadbeef\n")
  assert.equal(hasOperationInProgress(wt), true)
  const kept = cleanWorktrees({
    repoRoot: repo,
    apply: false,
    isClaimed: () => false,
    untouchedMinAgeMs: 0,
    findProcessInside: () => undefined,
  })
  assert.match(kept.entries.find((e) => e.path === wt)?.reason ?? "", /git operation is in progress/)
  rmSync(join(gitDir, "MERGE_HEAD"))

  writeFileSync(join(wt, "dirty.txt"), "changed\n")
  const dirty = inspectWorktreeDirtyState(wt)
  assert.equal(dirty.dirty, true)
  assert.equal(typeof dirty.newestActivityMs, "number")

  const refs = readRepoRefSnapshot(repo)
  assert.equal(refs.mainSha, git(["rev-parse", "refs/heads/main"]).trim())
  assert.equal(refs.landedByBranch.size, 0)
})
}

// --- worktree-atomic-recovery.test.ts ---
{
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
  const repo = cloneScratchRepo(join(root, "repo"), {
    userEmail: "atomic@test",
    userName: "Atomic Test",
    readmeContent: "init\n",
    commitMessage: "init",
    extraFiles: {
      ".rattorney/worktree.json": JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }),
    },
  })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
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
}

// --- worktree-freshness-and-overlaps.test.ts ---
{
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly remote: string
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnvironment(), encoding: "utf8" })
}

function commitFile(cwd: string, file: string, content: string, message: string): string {
  mkdirSync(join(cwd, file, ".."), { recursive: true })
  writeFileSync(join(cwd, file), content)
  runGit(cwd, ["add", file])
  runGit(cwd, ["commit", "-q", "-m", message])
  return runGit(cwd, ["rev-parse", "HEAD"]).trim()
}

function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-fresh-")))
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env: gitEnvironment() })
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  runGit(repo, ["init", "-q", "-b", "main"])
  runGit(repo, ["config", "user.email", "test@localhost"])
  runGit(repo, ["config", "user.name", "Test User"])
  runGit(repo, ["config", "core.hooksPath", "/dev/null"])
  runGit(repo, ["remote", "add", "origin", remote])
  writeFileSync(join(repo, ".rattorney", "worktree.json"), JSON.stringify({ copy_dirs: [], link_dirs: [] }))
  writeFileSync(join(repo, "src.ts"), "export const v = 1\n")
  runGit(repo, ["add", "-A"])
  runGit(repo, ["commit", "-q", "-m", "init"])
  runGit(repo, ["push", "-q", "-u", "origin", "main"])
  return { root, repo, remote }
}

test("clean 0-ahead session worktree fast-forwards to origin/main and stays reclaimable as untouched", (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const wt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_alpha" })
  assert.equal(wt.created, true)
  const initialSha = runGit(wt.path, ["rev-parse", "HEAD"]).trim()

  const newerSha = commitFile(fixture.repo, "upstream.txt", "new\n", "advance main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const refreshed = refreshCleanSessionWorktree(wt.path)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.previousSha, initialSha)
  assert.equal(refreshed.currentSha, newerSha)
  assert.equal(runGit(wt.path, ["rev-parse", "HEAD"]).trim(), newerSha)

  // Calling createSessionWorktree on an existing stale worktree also refreshes it cleanly.
  const newerSha2 = commitFile(fixture.repo, "upstream2.txt", "new2\n", "advance main again")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])
  const reopened = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_alpha" })
  assert.equal(reopened.created, false)
  assert.equal(runGit(wt.path, ["rev-parse", "HEAD"]).trim(), newerSha2)

  // Fast-forward refresh entries must keep an untouched session worktree reclaimable.
  const cleaned = cleanWorktrees({
    repoRoot: fixture.repo,
    apply: false,
    isClaimed: () => false,
    untouchedMinAgeMs: 0,
    findProcessInside: () => undefined,
  })
  const entry = cleaned.entries.find((e) => e.branch === "session/alpha")
  assert.equal(entry?.category, "untouched", entry?.reason)
})

test("landed session worktree that later fast-forwards on origin/main remains reclaimable as landed", (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const wt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_landed" })
  const landedSha = commitFile(wt.path, "done.txt", "landed\n", "landed work")
  runGit(wt.path, ["push", "-q", "origin", "HEAD:main"])
  runGit(fixture.repo, ["merge", "--ff-only", "origin/main"])
  runGit(fixture.repo, ["update-ref", "refs/landed/session/landed/2026-01-01T00-00-00-000Z", landedSha])

  const laterSha = commitFile(fixture.repo, "other.txt", "later\n", "another landing")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const refreshed = refreshCleanSessionWorktree(wt.path)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.currentSha, laterSha)

  const cleaned = cleanWorktrees({
    repoRoot: fixture.repo,
    apply: true,
    isClaimed: () => false,
    untouchedMinAgeMs: 3_600_000,
    findProcessInside: () => undefined,
  })
  const entry = cleaned.entries.find((e) => e.branch === "session/landed")
  assert.equal(entry?.category, "landed", entry?.reason)
  assert.equal(entry?.removed, true)
})

test("refresh skips dirty, ahead, non-session, and primary checkouts without losing work", (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const dirtyWt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_dirty" })
  const aheadWt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_ahead" })
  const featPath = join(fixture.root, "feat-wt")
  runGit(fixture.repo, ["worktree", "add", "-q", "-b", "feature/keep", featPath])

  writeFileSync(join(dirtyWt.path, "wip.txt"), "uncommitted\n")
  const aheadSha = commitFile(aheadWt.path, "mine.txt", "unlanded\n", "unlanded commit")

  commitFile(fixture.repo, "upstream.txt", "new\n", "advance main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  assert.equal(refreshCleanSessionWorktree(dirtyWt.path).refreshed, false)
  assert.equal(refreshCleanSessionWorktree(aheadWt.path).refreshed, false)
  assert.equal(runGit(aheadWt.path, ["rev-parse", "HEAD"]).trim(), aheadSha)
  assert.equal(refreshCleanSessionWorktree(featPath).refreshed, false)
  assert.equal(refreshCleanSessionWorktree(fixture.repo).refreshed, false)
})

test("detects unlanded sibling worktree overlaps and upstream file drift without blocking writes", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const wtA = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_a" })
  const wtB = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_b" })

  // Session A commits src.ts without landing (request already closed/absent).
  commitFile(wtA.path, "src.ts", "export const v = 2\n", "session A edits src.ts")

  // Meanwhile origin/main advances and modifies shared-main.ts and doc.md.
  commitFile(fixture.repo, "shared-main.ts", "export const m = 1\n", "main edits shared-main.ts")
  commitFile(fixture.repo, "doc.md", "updated doc\n", "main edits doc.md")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  // Session B also committed shared-main.ts on the old base.
  commitFile(wtB.path, "shared-main.ts", "export const m = 2\n", "session B edits shared-main.ts")

  const siblingOverlaps = findUnlandedSiblingOverlaps({
    repoRoot: wtB.path,
    currentBranch: wtB.branch,
    paths: ["src.ts", "unrelated.ts"],
  })
  assert.equal(siblingOverlaps.length, 1)
  assert.equal(siblingOverlaps[0]?.path, "src.ts")
  assert.equal(siblingOverlaps[0]?.branch, "session/a")
  assert.equal(siblingOverlaps[0]?.commitsAhead, 1)

  const branchDrift = findUpstreamFileDrift({ repoRoot: wtB.path })
  assert.ok(branchDrift)
  assert.equal(branchDrift.behind, 2)
  assert.deepEqual(branchDrift.overlappingPaths, ["shared-main.ts"])

  // Verify end-to-end through session-contract-tool: prompt emits drift warning, tool.before emits sibling & drift advisories.
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: wtB.path,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })

  const promptActions = await tool.handle({
    kind: "prompt",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    prompt: "continue working",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.ok(
    promptActions.some((a) => a.kind === "say" && a.text.includes("shared-main.ts") && a.text.includes("origin/main")),
    `expected drift advisory on prompt, got: ${JSON.stringify(promptActions)}`,
  )

  await engine.recordReading({
    session: "ses_b",
    requests: [{ "requested-action": "edit files", "expected-result": "files updated" }],
  })

  const writeActions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    tool: "write_file",
    path: join(wtB.path, "src.ts"),
  })
  assert.equal(writeActions.some((a) => a.kind === "refuse"), false)
  assert.ok(
    writeActions.some((a) => a.kind === "say" && a.text.includes("src.ts") && a.text.includes("session/a")),
    `expected sibling overlap advisory, got: ${JSON.stringify(writeActions)}`,
  )

  const driftWriteActions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    tool: "write_file",
    path: join(wtB.path, "doc.md"),
  })
  assert.ok(
    driftWriteActions.some((a) => a.kind === "say" && a.text.includes("doc.md") && a.text.includes("origin/main")),
    `expected upstream file-drift advisory on write, got: ${JSON.stringify(driftWriteActions)}`,
  )

  // Second write to the same file does not repeat the same advisory.
  const repeatActions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    tool: "write_file",
    path: join(wtB.path, "src.ts"),
  })
  assert.deepEqual(repeatActions, [])
})
}
