import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { landBranch } from "../src/land/land-branch.js"
import { syncPrimaryCheckout } from "../src/primary/sync-primary-checkout.js"
import { createWorktree } from "../src/worktree/create-worktree.js"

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
