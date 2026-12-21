import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { landBranch } from "../src/land/land-branch.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { MemoryStore } from "../src/store/memory.js"

/**
 * Proves TST-RAT-153 — the system requirements whose proof this suite carries.
 *
 * Every test works in a scratch repository of its own, with a bare repository as the remote:
 * the hooks of this machine are turned off in it (`core.hooksPath=/dev/null`), so nothing
 * outside the scratch directory is touched.
 */

/** A repository with a remote and a linked worktree that carries a commit. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Build a scratch repository with a remote and a linked worktree. */
function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-land-")))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "land@test"])
  git(["config", "user.name", "Land Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  writeFileSync(join(worktree, "feature.txt"), "the work\n")
  git(["add", "-A"], worktree)
  git(["commit", "-q", "-m", "the work"], worktree)
  return { root, repo, worktree, remote }
}

/** The landing of the branch of a fixture, with the checks of the features turned off. */
function land(
  fixture: Fixture,
  overrides: Partial<Parameters<typeof landBranch>[0]> = {},
): ReturnType<typeof landBranch> {
  return landBranch({
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-01-01",
    ...overrides,
  })
}

test("the landing refuses a branch that sits in the primary checkout", async () => {
  const fixture = makeFixture()
  const result = await land(fixture, { repoRoot: fixture.repo, worktreePath: fixture.repo, isPrimaryCheckout: true })

  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /primary checkout/)
})

test("the landing refuses a working tree that carries a change", async () => {
  const fixture = makeFixture()
  writeFileSync(join(fixture.worktree, "dirty.txt"), "uncommitted\n")
  const result = await land(fixture)

  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /carries a change/)
})

test("the landing refuses a branch that carries a merge commit", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "other.txt"), "other\n")
  execFileSync("git", ["add", "-A"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "other"], { cwd: fixture.repo, env })
  execFileSync("git", ["merge", "-q", "--no-ff", "-m", "merge main", "main"], {
    cwd: fixture.worktree,
    env,
  })

  const result = await land(fixture)
  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /merge commit/)
})

test("the dry run tells what it would do and changes nothing", async () => {
  const fixture = makeFixture()
  const result = await land(fixture, { dryRun: true })

  assert.equal(result.dryRun, true)
  assert.equal(result.published, false)
  assert.equal(result.commits.length, 1)
  const env = gitEnvironment()
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/landed"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.equal(refs, "")
})

test("the landing pushes the branch into the base branch of the remote", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  const tip = execFileSync("git", ["rev-parse", "feature/x"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  const result = await land(fixture)

  assert.equal(result.ok, true)
  assert.equal(result.published, true)
  assert.equal(result.landedRef, "refs/landed/feature/x/2026-01-01")
  assert.equal(existsIn(fixture.worktree, "feature.txt"), false)
  const remaining = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads/feature/x", result.backupRef], {
    cwd: fixture.repo, env, encoding: "utf8",
  })
  assert.equal(remaining, "")
  const remoteHead = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.remote,
    env,
    encoding: "utf8",
  }).trim()
  assert.equal(remoteHead, tip)
})

test("the landing keeps a backup ref and aborts the rebase on a conflict", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "README.md"), "changed on main\n")
  execFileSync("git", ["add", "-A"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "change on main"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
  writeFileSync(join(fixture.worktree, "README.md"), "changed on the branch\n")
  execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", "change on the branch"], { cwd: fixture.worktree, env })

  const result = await land(fixture)
  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /conflict/)
  const backup = execFileSync("git", ["rev-parse", "refs/land-backup/feature/x"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.equal(backup.length, 40)
  // The rebase was aborted: the worktree holds no rebase in progress.
  assert.equal(existsIn(fixture.worktree, ".git/rebase-merge"), false)
})

test("the landing fast-forwards the local base branch when it stays on this machine", async () => {
  const fixture = makeFixture()
  const before = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  const result = await land(fixture, { remote: "" })

  assert.equal(result.ok, true)
  assert.equal(result.landedRef, "refs/landed-local/feature/x/2026-01-01")
  const after = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(after, before)
})

/** Whether a path exists below a directory. */
function existsIn(dir: string, relative: string): boolean {
  try {
    execFileSync("test", ["-e", join(dir, relative)], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

test("the command line lands nothing in a dry run", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  const before = process.cwd()
  process.chdir(fixture.worktree)
  try {
    const code = await runCli(["land", "--dry-run", "--json"], new MemoryStore())
    assert.equal(code, 0)
  } finally {
    process.chdir(before)
  }
  // The branch and the worktree are still there: a dry run lands nothing.
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/landed"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.equal(refs, "")
  assert.equal(existsIn(fixture.repo, ".git/worktrees/wt"), true)
})

test("the landing records rebased commits under original request and session attribution before push", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  const originalSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.worktree,
    env,
    encoding: "utf8",
  }).trim()

  // Advance origin/main with a non-overlapping commit so rebase rewrites the branch commit SHA and tree.
  writeFileSync(join(fixture.repo, "other.txt"), "upstream work\n")
  execFileSync("git", ["add", "other.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "upstream work"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })

  const approved = new Set<string>([originalSha])
  const recorded: Array<{ sha: string; requestId?: string; sessionId?: string }> = []
  const result = await land(fixture, {
    commitGateEnabled: true,
    keepWorktree: true,
    checkLedger: (sha) => (approved.has(sha) ? [] : ["missing from ledger"]),
    findLedgerEntry: (sha) => (sha === originalSha ? { requestId: "req-orig", sessionId: "ses-orig" } : undefined),
    recordLedger: (sha, attribution) => {
      recorded.push({ sha, ...attribution })
      approved.add(sha)
    },
    requestId: "req-fallback",
    sessionId: "ses-fallback",
  })

  assert.equal(result.ok, true)
  assert.equal(result.unknown, false)
  assert.equal(recorded.length, 1)
  assert.notEqual(recorded[0]?.sha, originalSha)
  assert.equal(recorded[0]?.sha, result.landedSha)
  assert.equal(recorded[0]?.requestId, "req-orig")
  assert.equal(recorded[0]?.sessionId, "ses-orig")
})

test("local landing supports custom landed-ref prefix and skipFfBase for dirty primary checkouts", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  const beforeMain = execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
  // Dirty the primary checkout on an unrelated file; skipFfBase defers primary fast-forward and keeps backupRef.
  writeFileSync(join(fixture.repo, "README.md"), "dirty primary\n")

  const skipped = await land(fixture, {
    remote: "",
    skipFfBase: true,
    keepWorktree: true,
    landedRefPrefix: "refs/landed-offline",
  })

  assert.equal(skipped.ok, true)
  assert.equal(skipped.published, false)
  assert.equal(skipped.backupSha.length, 40)
  assert.equal(
    execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim(),
    beforeMain,
  )

  // With clean primary and custom landedRefPrefix, local landing writes refs/landed-offline/... directly.
  const fixture2 = makeFixture()
  const offline = await land(fixture2, {
    remote: "",
    keepWorktree: true,
    landedRefPrefix: "refs/landed-offline",
  })
  assert.equal(offline.ok, true)
  assert.equal(offline.landedRef, "refs/landed-offline/feature/x/2026-01-01")
})

test("--keep-worktree preserves an ordinary branch and checkout but releases the backup ref", async () => {
  const fixture = makeFixture()
  const result = await land(fixture, { keepWorktree: true })
  assert.ok(result.ok)
  assert.ok(existsIn(fixture.worktree, "feature.txt"))
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads/feature/x", result.backupRef], {
    cwd: fixture.repo, env: gitEnvironment(), encoding: "utf8",
  })
  assert.equal(refs.trim(), "refs/heads/feature/x")
})

test("a local landing keeps the OpenCode checkout until the session moves out", async () => {
  const { repo, worktree } = makeFixture()
  const sessionDir = repo + ".live"
  const env = gitEnvironment()
  execFileSync("git", ["branch", "-m", "session/live"], { cwd: worktree, env })
  execFileSync("git", ["worktree", "move", worktree, sessionDir], { cwd: repo, env })
  const before = process.cwd()
  process.chdir(sessionDir)
  try {
    const store = new MemoryStore()
    await gitRecordApprovedCommit(store, sessionDir)
    assert.equal(await runCli(["land", "--local", "--json"], store), 0)
    assert.ok(existsIn(sessionDir, "feature.txt"))
    assert.ok(existsIn(repo, "feature.txt"))
  } finally {
    process.chdir(before)
  }
})

test("land --finish removes a session worktree and its branch immediately", async () => {
  const { repo, worktree } = makeFixture()
  const sessionDir = repo + ".done"
  const env = gitEnvironment()
  execFileSync("git", ["branch", "-m", "session/done"], { cwd: worktree, env })
  execFileSync("git", ["worktree", "move", worktree, sessionDir], { cwd: repo, env })
  const before = process.cwd()
  process.chdir(sessionDir)
  try {
    const store = new MemoryStore()
    await gitRecordApprovedCommit(store, sessionDir)
    assert.equal(await runCli(["land", "--local", "--finish", "--json"], store), 0)
    assert.equal(existsIn(sessionDir, "feature.txt"), false)
    assert.ok(existsIn(repo, "feature.txt"))
  } finally {
    process.chdir(before)
  }
})

test("local landing recognizes .worktrees/<slug> session worktrees and removes them on --finish", async () => {
  const { repo, worktree } = makeFixture()
  const env = gitEnvironment()
  const sessionDir = join(repo, ".worktrees", "inrepo")
  mkdirSync(join(repo, ".worktrees"), { recursive: true })
  execFileSync("git", ["branch", "-m", "session/inrepo"], { cwd: worktree, env })
  execFileSync("git", ["worktree", "move", worktree, sessionDir], { cwd: repo, env })
  const before = process.cwd()
  process.chdir(sessionDir)
  try {
    const store = new MemoryStore()
    await gitRecordApprovedCommit(store, sessionDir)
    assert.equal(await runCli(["land", "--local", "--json"], store), 0)
    assert.ok(existsIn(sessionDir, "feature.txt"), ".worktrees/<slug> stays open without --finish")
    assert.ok(existsIn(repo, "feature.txt"))
    // A second commit landed with --finish removes .worktrees/<slug> immediately.
    writeFileSync(join(sessionDir, "second.txt"), "two\n")
    execFileSync("git", ["add", "second.txt"], { cwd: sessionDir, env })
    execFileSync("git", ["commit", "-q", "-m", "second"], { cwd: sessionDir, env })
    await gitRecordApprovedCommit(store, sessionDir)
    assert.equal(await runCli(["land", "--local", "--finish", "--json"], store), 0)
    assert.equal(existsIn(sessionDir, "second.txt"), false)
    assert.ok(existsIn(repo, "second.txt"))
  } finally {
    process.chdir(before)
  }
})
