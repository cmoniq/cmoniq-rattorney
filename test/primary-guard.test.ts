import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { landBranch } from "../src/land/land-branch.js"
import { guardedFastForward } from "../src/primary/guarded-fast-forward.js"
import { syncPrimaryCheckout } from "../src/primary/sync-primary-checkout.js"
import { createWorktree } from "../src/worktree/create-worktree.js"
import { createGitConfigCache, createWorktreeFactsCache } from "../src/hooks/git-facts-cache.js"
import { createSessionContractTool, gitApprovedPaths, gitBuildApprovedTree, gitDir, handleRattorneyMcpRequest, MemoryStore, readWorktreeFacts, RequestContractEngine, WorkEngine } from "../src/index.js"

// --- primary-guard.test.ts ---
{
/**
 * Proves SRQ-RAT-163 — the guarded move of the base branch of the primary checkout and the
 * report of the landing.
 *
 * The cases are the cases of the fast-forward of the primary checkout: a dirty file that the fast-forward does not
 * touch survives it, a dirty file that it touches stops it, and the result of the landing
 * names what the landing left in the primary checkout.
 */

/** A repository with a remote, a primary checkout on the base branch and a linked worktree. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Build a scratch repository with a remote and a linked worktree that carries a commit. */
function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-primary-guard-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "guard@test"])
  git(["config", "user.name", "Guard Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  // The branch changes a file that the primary checkout holds and adds a new one.
  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  writeFileSync(join(worktree, "README.md"), "the work of the branch\n")
  writeFileSync(join(worktree, "feature.txt"), "the work of the branch\n")
  git(["add", "-A"], worktree)
  git(["commit", "-q", "-m", "the work"], worktree)
  return { root, repo, worktree, remote }
}

/** The commit a ref stands at. */
function shaOf(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", ref], {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** The content of a file of a checkout. */
function contentOf(path: string): string {
  return readFileSync(path, "utf8")
}

/** The guarded move of the base branch of the primary checkout of a fixture. */
function guard(fixture: Fixture, tip: string) {
  return guardedFastForward({
    repoRoot: fixture.repo,
    checkoutPath: fixture.repo,
    base: "main",
    tip,
  })
}

/** The options of a landing of the branch of a fixture. */
function landOptions(fixture: Fixture): Parameters<typeof landBranch>[0] {
  return {
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: true,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-01-01",
  }
}

test("a dirty file that the fast-forward does not touch survives the fast-forward", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, true)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.worktree, "HEAD"))
  assert.notEqual(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "unrelated.txt")), "the uncommitted work\n")
})

test("a dirty file that the fast-forward touches stops the fast-forward", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, false)
  assert.deepEqual(result.overlapping, ["README.md"])
  assert.match(result.problems.join("\n"), /README\.md/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "README.md")), "the uncommitted work\n")
})

test("an untracked file that the fast-forward touches stops the fast-forward", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "feature.txt"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, false)
  assert.deepEqual(result.overlapping, ["feature.txt"])
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "feature.txt")), "the uncommitted work\n")
})

test("the file that the fast-forward does not touch is no obstacle", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")
  writeFileSync(join(fixture.repo, "other.txt"), "the work of another session\n")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, false)
  assert.ok(!result.overlapping.includes("other.txt"))
  assert.match(result.problems.join("\n"), /are no obstacle/)
})

test("the refusal names the two ways out and no bypass", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  const refusal = result.problems.join("\n")
  assert.match(refusal, /Two ways out/)
  assert.match(refusal, /Simon decides/)
  assert.ok(!refusal.includes("--no-verify"))
})

test("the landing refuses to move the base branch of a dirty primary checkout", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = await landBranch({ ...landOptions(fixture), remote: "" })

  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /README\.md/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "README.md")), "the uncommitted work\n")
})

test("the landing moves the base branch and keeps the dirty file byte-identical", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")

  const result = await landBranch({ ...landOptions(fixture), remote: "" })

  assert.equal(result.ok, true)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.worktree, "HEAD"))
  assert.equal(contentOf(join(fixture.repo, "unrelated.txt")), "the uncommitted work\n")
})

test("the landing names the commits of the local base branch that it did not carry", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  // The local base branch holds a commit that the landing does not carry.
  writeFileSync(join(fixture.repo, "local.txt"), "the local work\n")
  execFileSync("git", ["add", "local.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "the local commit"], { cwd: fixture.repo, env })

  const result = await landBranch(landOptions(fixture))

  assert.equal(result.ok, true)
  assert.equal(result.localOnlyCommits.length, 1)
  assert.match(result.localOnlyCommits[0] ?? "", /the local commit/)
})

test("the landing names the uncommitted entries of the primary checkout", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")

  const result = await landBranch(landOptions(fixture))

  assert.equal(result.ok, true)
  assert.equal(result.uncommittedEntries.length, 1)
  assert.match(result.uncommittedEntries[0] ?? "", /unrelated\.txt/)
})

test("the landing names the uncommitted entries even when the worktree is removed", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")

  const result = await landBranch({ ...landOptions(fixture), keepWorktree: false })

  assert.equal(result.ok, true)
  assert.equal(result.uncommittedEntries.length, 1)
  assert.match(result.uncommittedEntries[0] ?? "", /unrelated\.txt/)
})
}

// --- primary-sync.test.ts ---
{
/**
 * Proves SRQ-RAT-152, SRQ-RAT-161, SRQ-RAT-163, SRQ-RAT-164 — serialized primary checkout
 * synchronization, automatic lossless realignment, explicit failure surfacing (with after-hook
 * protection), and `createWorktree` defaulting to `origin/main`.
 */

interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-primary-sync-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "sync@test"])
  git(["config", "user.name", "Sync Test"])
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

function shaOf(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", ref], { cwd, env: gitEnvironment(), encoding: "utf8" }).trim()
}

function landOptions(
  fixture: Fixture,
  overrides: Partial<Parameters<typeof landBranch>[0]> = {},
): Parameters<typeof landBranch>[0] {
  return {
    repoRoot: fixture.worktree,
    primaryRoot: fixture.repo,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: true,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-01-01",
    ...overrides,
  }
}

test("online landing automatically realigns lossless diverged local main and runs after-hooks", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()

  // Commit A on local main, then land an equivalent copy of A on top of another commit on origin/main
  // (simulating a rescue rebase that left local main diverged with patch-equivalent history).
  writeFileSync(join(fixture.repo, "rescued.txt"), "rescued content\n")
  execFileSync("git", ["add", "rescued.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "rescued commit"], { cwd: fixture.repo, env })
  const divergedLocalMain = shaOf(fixture.repo, "main")

  const rescueWt = join(fixture.root, "rescue")
  execFileSync("git", ["worktree", "add", "-q", "-b", "rescue/tmp", rescueWt, "origin/main"], { cwd: fixture.repo, env })
  writeFileSync(join(rescueWt, "other.txt"), "other upstream\n")
  execFileSync("git", ["add", "other.txt"], { cwd: rescueWt, env })
  execFileSync("git", ["commit", "-q", "-m", "other upstream"], { cwd: rescueWt, env })
  execFileSync("git", ["cherry-pick", divergedLocalMain], { cwd: rescueWt, env })
  execFileSync("git", ["push", "-q", "origin", "rescue/tmp:refs/heads/main"], { cwd: rescueWt, env })
  execFileSync("git", ["worktree", "remove", "--force", rescueWt], { cwd: fixture.repo, env })

  // Keep an unrelated uncommitted file in primary checkout: it must survive byte-identically.
  writeFileSync(join(fixture.repo, "keep.txt"), "untouched dirty file\n")
  const afterMarker = join(fixture.root, "after-ran.txt")

  const result = await landBranch(
    landOptions(fixture, {
      hooks: { source: ".rattorney/land.json", before: [], after: [`git rev-parse HEAD > ${afterMarker}`] },
    }),
  )

  assert.equal(result.ok, true)
  assert.equal(result.primarySynced, true)
  assert.equal(result.primarySyncWarning, "")
  assert.match(result.primaryRealignBackupRef, /^refs\/main-backup\//)
  assert.equal(shaOf(fixture.repo, "main"), result.landedSha)
  assert.equal(shaOf(fixture.repo, result.primaryRealignBackupRef), divergedLocalMain)
  assert.equal(readFileSync(join(fixture.repo, "keep.txt"), "utf8"), "untouched dirty file\n")
  assert.equal(result.afterRuns[0]?.ok, true)
  assert.equal(readFileSync(afterMarker, "utf8").trim(), result.landedSha)
})

test("online landing surfaces primary sync failure and skips after-hooks when local main has unpushed commits", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()

  writeFileSync(join(fixture.repo, "unpushed.txt"), "only on local main\n")
  execFileSync("git", ["add", "unpushed.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "unpushed local commit"], { cwd: fixture.repo, env })
  const beforeMain = shaOf(fixture.repo, "main")

  const afterMarker = join(fixture.root, "should-not-run.txt")
  const result = await landBranch(
    landOptions(fixture, {
      hooks: { source: ".rattorney/land.json", before: [], after: [`touch ${afterMarker}`] },
    }),
  )

  assert.equal(result.ok, true, "remote push itself still succeeded")
  assert.equal(result.primarySynced, false)
  assert.match(result.primarySyncWarning, /Automatic lossless realignment was refused/)
  assert.equal(shaOf(fixture.repo, "main"), beforeMain, "unpushed local commit was never discarded")
  assert.equal(existsSync(afterMarker), false, "after-hooks must not rebuild stale primary checkout")
  assert.equal(result.afterRuns[0]?.ok, false)
  assert.match(result.afterRuns[0]?.output ?? "", /skipped because the primary checkout did not advance/)
})

test("online landing refuses realignment and skips after-hooks when primary has overlapping dirty file", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "feature.txt"), "dirty primary version\n")
  const beforeMain = shaOf(fixture.repo, "main")

  const afterMarker = join(fixture.root, "should-not-run-dirty.txt")
  const result = await landBranch(
    landOptions(fixture, {
      hooks: { source: ".rattorney/land.json", before: [], after: [`touch ${afterMarker}`] },
    }),
  )

  assert.equal(result.ok, true)
  assert.equal(result.primarySynced, false)
  assert.match(result.primarySyncWarning, /feature\.txt/)
  assert.equal(shaOf(fixture.repo, "main"), beforeMain)
  assert.equal(readFileSync(join(fixture.repo, "feature.txt"), "utf8"), "dirty primary version\n")
  assert.equal(existsSync(afterMarker), false)
  assert.equal(result.afterRuns[0]?.ok, false)
})

test("syncPrimaryCheckout fails loudly on active sync lock and reclaims stale locks", (t) => {
  const fixture = makeFixture(t)
  const tip = shaOf(fixture.worktree, "HEAD")
  execFileSync("git", ["push", "-q", "origin", "feature/x:refs/heads/main"], {
    cwd: fixture.worktree,
    env: gitEnvironment(),
  })
  const lockPath = join(fixture.repo, ".git", "rattorney-primary-sync.lock")
  writeFileSync(lockPath, JSON.stringify({ pid: 99999, at: new Date().toISOString() }), "utf8")

  const blocked = syncPrimaryCheckout({
    repoRoot: fixture.worktree,
    base: "main",
    remote: "origin",
    tip,
    lockWaitMs: 120,
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.action, "failed")
  assert.match(blocked.warning, /primary checkout sync lock/)

  // Age the lock past the stale threshold -> reclaimed cleanly.
  const staleTime = new Date(Date.now() - 120_000)
  utimesSync(lockPath, staleTime, staleTime)
  const recovered = syncPrimaryCheckout({
    repoRoot: fixture.worktree,
    base: "main",
    remote: "origin",
    tip,
    lockWaitMs: 500,
  })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.action, "fast-forwarded")
  assert.equal(shaOf(fixture.repo, "main"), tip)
})

test("createWorktree defaults to origin/main when present instead of diverged primary HEAD", (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  const originMain = shaOf(fixture.repo, "origin/main")

  // Diverge local main from origin/main.
  writeFileSync(join(fixture.repo, "local-only.txt"), "local\n")
  execFileSync("git", ["add", "local-only.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "local only"], { cwd: fixture.repo, env })
  const localMain = shaOf(fixture.repo, "main")
  assert.notEqual(localMain, originMain)

  const created = createWorktree({
    repoRoot: fixture.repo,
    branch: "feature/from-origin",
    path: join(fixture.root, "wt-origin"),
  })
  assert.equal(shaOf(created.path, "HEAD"), originMain)

  const explicit = createWorktree({
    repoRoot: fixture.repo,
    branch: "feature/from-explicit",
    path: join(fixture.root, "wt-explicit"),
    from: "main",
  })
  assert.equal(shaOf(explicit.path, "HEAD"), localMain)
})

test("online landing auto-realigns primary when rebased local main commit had shifted context lines", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  const git = (args: string[], cwd: string): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  // Shared base file where upstream and local edit neighboring lines (2 lines apart -> shifted hunk context).
  writeFileSync(
    join(fixture.repo, "pkg.json"),
    '{\n  "files": [\n    "README.md"\n  ],\n  "scripts": {\n    "build": "tsc"\n  }\n}\n',
  )
  git(["add", "pkg.json"], fixture.repo)
  git(["commit", "-q", "-m", "add pkg.json"], fixture.repo)
  git(["push", "-q", "origin", "main"], fixture.repo)

  // Local main commits a change to `files`.
  writeFileSync(
    join(fixture.repo, "pkg.json"),
    '{\n  "files": [\n    "README.md",\n    "assets"\n  ],\n  "scripts": {\n    "build": "tsc"\n  }\n}\n',
  )
  git(["add", "pkg.json"], fixture.repo)
  git(["commit", "-q", "-m", "add assets to files"], fixture.repo)
  const localMainSha = shaOf(fixture.repo, "main")

  // Upstream changes adjacent `scripts.build`, then rebases/lands the local `files` change on top.
  const rescueWt = join(fixture.root, "rescue-shifted")
  git(["worktree", "add", "-q", "-b", "rescue/shifted", rescueWt, "origin/main"], fixture.repo)
  writeFileSync(
    join(rescueWt, "pkg.json"),
    '{\n  "files": [\n    "README.md"\n  ],\n  "scripts": {\n    "build": "tsc && chmod +x dist/cli.js"\n  }\n}\n',
  )
  git(["add", "pkg.json"], rescueWt)
  git(["commit", "-q", "-m", "update build script"], rescueWt)
  git(["cherry-pick", localMainSha], rescueWt)
  git(["push", "-q", "origin", "rescue/shifted:refs/heads/main"], rescueWt)
  git(["worktree", "remove", "--force", rescueWt], fixture.repo)

  // Confirm git cherry itself reports `+` because the trailing context line shifted.
  git(["fetch", "-q", "origin", "main"], fixture.repo)
  assert.match(git(["cherry", "origin/main", "main"], fixture.repo), /^\+ /)

  const afterMarker = join(fixture.root, "after-shifted.txt")
  const result = await landBranch(
    landOptions(fixture, {
      hooks: { source: ".rattorney/land.json", before: [], after: [`git rev-parse HEAD > ${afterMarker}`] },
    }),
  )

  assert.equal(result.ok, true)
  assert.equal(result.primarySynced, true)
  assert.equal(result.primarySyncWarning, "")
  assert.match(result.primaryRealignBackupRef, /^refs\/main-backup\//)
  assert.equal(shaOf(fixture.repo, "main"), result.landedSha)
  assert.equal(result.afterRuns[0]?.ok, true)
  assert.equal(readFileSync(afterMarker, "utf8").trim(), result.landedSha)
})
}

// --- git-perf-overhead.test.ts ---
{
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function initRepo(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rat-git-perf-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test"])
  git(dir, ["config", "user.email", "test@localhost"])
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# init\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

test("readWorktreeFacts and stat-validated caches work across primary/worktree and invalidate on branch/config edits", (t) => {
  const repo = initRepo(t)
  const wtDir = join(tmpdir(), `rat-wt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
  git(repo, ["worktree", "add", "-b", "feat/cache", wtDir])
  t.after(() => {
    try {
      git(repo, ["worktree", "remove", "--force", wtDir])
    } catch {
      rmSync(wtDir, { recursive: true, force: true })
    }
  })

  let factCalls = 0
  const cachedFacts = createWorktreeFactsCache((dir) => {
    factCalls += 1
    return readWorktreeFacts(dir)
  })

  const p1 = cachedFacts(repo)
  const p2 = cachedFacts(repo)
  assert.ok(p1 && p2)
  assert.equal(factCalls, 1, "second call hits cache")
  assert.equal(p1.branch, "main")
  assert.equal(p1.isPrimaryCheckout, true)
  assert.equal(p1.repoRoot, repo)

  const w1 = cachedFacts(wtDir)
  assert.ok(w1)
  assert.equal(w1.branch, "feat/cache")
  assert.equal(w1.isPrimaryCheckout, false)
  assert.equal(w1.repoCommon, p1.repoCommon)
  assert.equal(factCalls, 2)

  // Branch switch mutates HEAD and immediately invalidates the cache.
  git(repo, ["checkout", "-b", "topic/switched"])
  const p3 = cachedFacts(repo)
  assert.equal(p3?.branch, "topic/switched")
  assert.equal(factCalls, 3)

  // git config cache hits on repeat and immediately invalidates when local config changes.
  let cfgCalls = 0
  const cfgCache = createGitConfigCache(
    (cwd, key) => {
      cfgCalls += 1
      try {
        return git(cwd, ["config", "--get", key]).trim()
      } catch {
        return ""
      }
    },
    () => "",
  )
  assert.equal(cfgCache.getLocal(repo, p1.repoCommon, "rattorney.guardMainBranch"), "")
  assert.equal(cfgCache.getLocal(repo, p1.repoCommon, "rattorney.guardMainBranch"), "")
  assert.equal(cfgCalls, 1)

  git(repo, ["config", "rattorney.guardMainBranch", "block"])
  assert.equal(cfgCache.getLocal(repo, p1.repoCommon, "rattorney.guardMainBranch"), "block")
  assert.equal(cfgCalls, 2)
})

test("session-contract-tool skips checkout lookup on read-only PostToolUse and avoids duplicate PreToolUse resolveFacts", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  let resolveCount = 0
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/repo/.worktrees/feat",
    resolveFacts: () => {
      resolveCount += 1
      return {
        repoRoot: "/repo/.worktrees/feat",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git/worktrees/feat",
        branch: "feat/x",
        isPrimaryCheckout: false,
      }
    },
    guardMode: () => "warn",
    checkoutGuardMode: () => "off",
  })

  await engine.recordPrompt({ session: "s_perf", prompt: "edit file", repo: "/repo/.worktrees/feat" })
  await engine.recordReading({
    session: "s_perf",
    requests: [{ "requested-action": "edit a.ts", "expected-result": "a.ts updated" }],
  })
  resolveCount = 0

  // Read-only PostToolUse hooks must not resolve git worktree facts at all.
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Read", path: "/repo/.worktrees/feat/a.ts", result: "ok", cwd: "/repo/.worktrees/feat" })
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Grep", result: "ok", cwd: "/repo/.worktrees/feat" })
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Bash", command: "git status", result: "ok", cwd: "/repo/.worktrees/feat" })
  assert.equal(resolveCount, 0, "read-only PostToolUse should not invoke resolveFacts")

  // Mutating PreToolUse reuses checkout facts instead of calling resolveFacts twice.
  await tool.handle({ kind: "tool.before", ide: "claude-code", sessionId: "s_perf", tool: "Edit", path: "/repo/.worktrees/feat/a.ts", cwd: "/repo/.worktrees/feat" })
  assert.equal(resolveCount, 1, "PreToolUse Edit should resolve facts only once")

  // Mutating PostToolUse still records written path.
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Edit", path: "/repo/.worktrees/feat/a.ts", result: "ok", cwd: "/repo/.worktrees/feat" })
  assert.deepEqual((await engine.governingRecord("s_perf"))?.paths, ["a.ts"])
})

test("batched gitApprovedPaths, gitBuildApprovedTree, and batch validate_request bind identical approval trees", async (t) => {
  const repo = initRepo(t)
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n", "utf8")
  writeFileSync(join(repo, "ignored.log"), "skip\n", "utf8")
  const files: string[] = []
  for (let i = 0; i < 8; i += 1) {
    const name = `mod_${i}.ts`
    writeFileSync(join(repo, name), `export const v${i} = ${i}\n`, "utf8")
    files.push(name)
  }
  unlinkSync(join(repo, "README.md"))

  const approved = gitApprovedPaths(repo, [...files, "README.md", "ignored.log", "nonexistent.ts", "../outside.ts"])
  assert.deepEqual(approved, [...files, "README.md"])

  const batchedTree = gitBuildApprovedTree(repo, approved)
  git(repo, ["add", "-A", "--", ...approved])
  assert.equal(batchedTree, git(repo, ["write-tree"]).trim())

  // Error fallback still names the exact failing path.
  assert.throws(() => gitBuildApprovedTree(repo, ["mod_0.ts", "ignored.log"]), /the path cannot be approved: ignored\.log/)

  // Batch validate_request omitting expected-result binds commit approval cleanly across all items.
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps = { engine, store, work: new WorkEngine(store), defaultSession: "s_batch", repoRoot: repo, warn: () => {} }
  await engine.recordPrompt({ session: "s_batch", prompt: "do 3 tasks", repo })
  const reading = await engine.recordReading({
    session: "s_batch",
    requests: [
      { "requested-action": "task 1", "expected-result": "r1 done" },
      { "requested-action": "task 2", "expected-result": "r2 done" },
      { "requested-action": "task 3", "expected-result": "r3 done" },
    ],
  })
  await engine.recordWrittenPaths("s_batch", files)
  const [r1, r2, r3] = reading.raisedIds!

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "s_batch",
          validations: [
            { request: r1, verdict: "completed", evidence: "ok 1" },
            { request: r2, verdict: "completed", evidence: "ok 2" },
            { request: r3, verdict: "completed", evidence: "ok 3" },
          ],
        },
      },
    },
    deps,
  )
  const text = (res?.result as { content: Array<{ text: string }> }).content[0].text
  assert.match(text, /Commit approval bound/)
  const approval = await store.getApprovalToken(gitDir(repo))
  assert.ok(approval)
  assert.equal(approval.tree, gitBuildApprovedTree(repo, files))
  assert.equal((await engine.governingRecord("s_batch"))?.state, "validated")
})
}
