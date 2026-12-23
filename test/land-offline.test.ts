import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { gitCommonDir } from "../src/hooks/git-checkout.js"
import { MemoryStore } from "../src/store/memory.js"
import { CachedRemoteStore, RemoteHttpStore, SplitStore, SqliteStore } from "../src/index.js"
import { SERVICE_TOKEN } from "./offline-fixtures.js"
import type { LedgerAttribution } from "../src/land/land-attribution.js"
import { landBranch } from "../src/land/land-branch.js"

// --- land-offline.test.ts ---
{
/**
 * Proves SRQ-RAT-162 — the ledger of a landing lives in local SQLite, so commit approval
 * checks and post-rebase attribution work identically whether the shared board is online or down.
 */

interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-land-offline-")))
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

function tipOf(fixture: Fixture): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.worktree,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** A SplitStore with local SQLite and a dead board (simulating a board outage). */
function offlineSplitStore(fixture: Fixture): SplitStore {
  return new SplitStore({
    local: new SqliteStore({ path: join(fixture.root, "local.db") }),
    shared: new CachedRemoteStore({
      remote: new RemoteHttpStore({ url: "http://127.0.0.1:1", token: SERVICE_TOKEN, timeoutMs: 300 }),
      cacheDir: join(fixture.root, "cache"),
      sessionId: "ses_land_offline",
    }),
  })
}

async function land(
  fixture: Fixture,
  store: MemoryStore | SplitStore,
  extraArgs: string[] = [],
): Promise<number> {
  const before = process.cwd()
  process.chdir(fixture.worktree)
  try {
    return await runCli(["land", ...extraArgs, "--json"], store)
  } finally {
    process.chdir(before)
  }
}

test("the local SQLite ledger approves an online landing even when the shared board is down", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  const store = offlineSplitStore(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-local",
    sessionId: "ses-local",
  })

  const code = await land(fixture, store)

  assert.equal(code, 0)
  const published = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.remote,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.equal(published, tip)
})

test("a commit without an approval in the local SQLite ledger is not landed", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  const store = offlineSplitStore(fixture)

  const code = await land(fixture, store)

  assert.equal(code, 1)
  const published = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.remote,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(published, tip)
})

test("the attribution of a rebased commit is carried over in local SQLite even while the board is down", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  const store = offlineSplitStore(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-orig",
    sessionId: "ses-orig",
  })
  // Advance origin/main so rebase rewrites the branch commit.
  writeFileSync(join(fixture.repo, "other.txt"), "upstream work\n")
  execFileSync("git", ["add", "other.txt"], { cwd: fixture.repo, env: gitEnvironment() })
  execFileSync("git", ["commit", "-q", "-m", "upstream work"], { cwd: fixture.repo, env: gitEnvironment() })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env: gitEnvironment() })

  const code = await land(fixture, store)

  assert.equal(code, 0)
  const landed = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.remote,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(landed, tip, "the rebase rewrote the commit of the branch")
  const entries = await store.listApprovedCommits(gitCommonDir(fixture.repo))
  const recorded = entries.find((entry) => entry.sha === landed)
  assert.equal(recorded?.requestId, "req-orig")
  assert.equal(recorded?.sessionId, "ses-orig")
})

test("a conflict stops the landing and keeps the backup ref while the board is down", async (t) => {
  const fixture = makeFixture(t)
  const store = offlineSplitStore(fixture)
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "feature.txt"), "the other work\n")
  execFileSync("git", ["add", "feature.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "other work"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
  const tip = tipOf(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, { sha: tip })

  const code = await land(fixture, store)

  assert.equal(code, 1)
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/land-backup"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.match(refs, /refs\/land-backup\/feature\/x/)
})
}

// --- land-conflict-recovery.test.ts ---
{
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-conflict-")))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const runGit = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  runGit(["init", "-q", "-b", "main"])
  runGit(["config", "user.email", "land@test"])
  runGit(["config", "user.name", "Land Test"])
  runGit(["config", "core.hooksPath", "/dev/null"])
  runGit(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "line 1\n")
  runGit(["add", "-A"])
  runGit(["commit", "-q", "-m", "init"])
  runGit(["push", "-q", "-u", "origin", "main"])
  runGit(["worktree", "add", "-q", "-b", "feature/x", worktree])
  return { root, repo, worktree, remote }
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnvironment(), encoding: "utf8" })
}

function commitFile(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content)
  runGit(cwd, ["add", file])
  runGit(cwd, ["commit", "-q", "-m", message])
  return runGit(cwd, ["rev-parse", "HEAD"]).trim()
}

function refSha(cwd: string, ref: string): string {
  try {
    return runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]).trim()
  } catch {
    return ""
  }
}

function resolveRebaseConflict(worktree: string, upstream: string, resolvedContent: string): void {
  try {
    runGit(worktree, ["rebase", upstream])
    assert.fail("expected manual git rebase to hit a conflict")
  } catch {
    // Expected conflict pause during manual rebase.
  }
  writeFileSync(join(worktree, "README.md"), resolvedContent)
  runGit(worktree, ["add", "README.md"])
  execFileSync("git", ["rebase", "--continue"], {
    cwd: worktree,
    env: { ...gitEnvironment(), GIT_EDITOR: "true" },
    encoding: "utf8",
  })
}

function landWithLedger(
  fixture: Fixture,
  ledger: Map<string, LedgerAttribution>,
  overrides: Partial<Parameters<typeof landBranch>[0]> = {},
): ReturnType<typeof landBranch> {
  return landBranch({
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
    documentationWarningEnabled: false,
    commitGateEnabled: true,
    checkCommitFormat: () => [],
    checkLedger: (sha) => (ledger.has(sha) ? [] : ["missing from ledger"]),
    findLedgerEntry: (sha) => ledger.get(sha),
    recordLedger: (sha, attribution) => {
      ledger.set(sha, attribution)
    },
    stamp: "2026-01-01",
    ...overrides,
  })
}

test("after a manual conflict rebase, rattorney land recovers ledger attribution and clears the backup ref", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const shaA = commitFile(fixture.worktree, "notes.txt", "clean commit\n", "add clean notes")
  const shaB = commitFile(fixture.worktree, "README.md", "branch version\n", "update readme on branch")
  const ledger = new Map<string, LedgerAttribution>([
    [shaA, { requestId: "req-a", sessionId: "ses-a" }],
    [shaB, { requestId: "req-b", sessionId: "ses-b" }],
  ])

  commitFile(fixture.repo, "README.md", "main version\n", "update readme on main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  // First landing aborts on conflict and leaves refs/land-backup/feature/x.
  const first = await landWithLedger(fixture, ledger)
  assert.equal(first.ok, false)
  assert.equal(first.conflict, true)
  assert.equal(refSha(fixture.repo, "refs/land-backup/feature/x"), shaB)

  // Follow the exact conflict way-out: manual rebase + resolve, then rattorney land.
  resolveRebaseConflict(fixture.worktree, "origin/main", "main + branch merged\n")

  // Dry run previews success without writing new ledger entries or removing the backup ref.
  const ledgerSizeBeforeDryRun = ledger.size
  const dry = await landWithLedger(fixture, ledger, { dryRun: true })
  assert.equal(dry.ok, true, dry.problems.join("\n"))
  assert.equal(ledger.size, ledgerSizeBeforeDryRun)
  assert.equal(refSha(fixture.repo, "refs/land-backup/feature/x"), shaB)

  // Real landing recovers attribution for both commits, pushes cleanly, and deletes backup ref.
  const second = await landWithLedger(fixture, ledger)
  assert.equal(second.ok, true, second.problems.join("\n"))
  assert.equal(second.published, true)
  assert.equal(refSha(fixture.repo, "refs/land-backup/feature/x"), "")
  assert.equal(readFileSync(join(fixture.repo, "README.md"), "utf8"), "main + branch merged\n")
  assert.equal(readFileSync(join(fixture.repo, "notes.txt"), "utf8"), "clean commit\n")

  const landedCommits = runGit(fixture.repo, ["rev-list", "--reverse", `${second.baseSha}..${second.landedSha}`])
    .trim()
    .split("\n")
  assert.equal(landedCommits.length, 2)
  assert.deepEqual(ledger.get(landedCommits[0]!), { requestId: "req-a", sessionId: "ses-a" })
  assert.deepEqual(ledger.get(landedCommits[1]!), { requestId: "req-b", sessionId: "ses-b" })
})

test("conflict recovery still succeeds when origin/main moves again before the retry landing", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const shaB = commitFile(fixture.worktree, "README.md", "branch version\n", "update readme on branch")
  const ledger = new Map<string, LedgerAttribution>([[shaB, { requestId: "req-b", sessionId: "ses-b" }]])

  commitFile(fixture.repo, "README.md", "main version\n", "update readme on main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const first = await landWithLedger(fixture, ledger)
  assert.equal(first.ok, false)
  assert.equal(first.conflict, true)

  resolveRebaseConflict(fixture.worktree, "origin/main", "resolved content\n")

  // Another unrelated commit lands on origin/main before the retry runs.
  commitFile(fixture.repo, "unrelated.txt", "another session\n", "unrelated upstream commit")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const second = await landWithLedger(fixture, ledger)
  assert.equal(second.ok, true, second.problems.join("\n"))
  assert.equal(refSha(fixture.repo, "refs/land-backup/feature/x"), "")
  assert.equal(readFileSync(join(fixture.repo, "README.md"), "utf8"), "resolved content\n")
  assert.equal(readFileSync(join(fixture.repo, "unrelated.txt"), "utf8"), "another session\n")
  assert.deepEqual(ledger.get(second.landedSha), { requestId: "req-b", sessionId: "ses-b" })
})

test("conflict recovery refuses an extra unapproved commit added after the manual rebase", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const shaB = commitFile(fixture.worktree, "README.md", "branch version\n", "update readme on branch")
  const ledger = new Map<string, LedgerAttribution>([[shaB, { requestId: "req-b", sessionId: "ses-b" }]])

  commitFile(fixture.repo, "README.md", "main version\n", "update readme on main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const first = await landWithLedger(fixture, ledger)
  assert.equal(first.conflict, true)

  resolveRebaseConflict(fixture.worktree, "origin/main", "resolved content\n")
  const sneakSha = commitFile(fixture.worktree, "sneak.txt", "unapproved\n", "brand new unapproved commit")

  const second = await landWithLedger(fixture, ledger)
  assert.equal(second.ok, false)
  assert.match(second.problems.join("\n"), new RegExp(sneakSha))
  assert.match(second.problems.join("\n"), /not approved in the ledger/)
})

test("a stale backup ref on the same base (without rebasing onto newer upstream) is still refused", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const shaB = commitFile(fixture.worktree, "README.md", "branch version\n", "update readme on branch")
  const ledger = new Map<string, LedgerAttribution>([[shaB, { requestId: "req-b", sessionId: "ses-b" }]])

  // Simulate an unfinished earlier landing leaving refs/land-backup/feature/x on the same base.
  runGit(fixture.repo, ["update-ref", "refs/land-backup/feature/x", shaB])
  const amendedSha = commitFile(fixture.worktree, "extra.txt", "amended\n", "extra commit on old base")
  ledger.set(amendedSha, { requestId: "req-extra", sessionId: "ses-b" })

  const result = await landWithLedger(fixture, ledger)
  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /backup ref of the branch points to another commit/)
})

test("conflict recovery also clears the stale backup ref when commitGate is off", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  commitFile(fixture.worktree, "README.md", "branch version\n", "update readme on branch")
  commitFile(fixture.repo, "README.md", "main version\n", "update readme on main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const emptyLedger = new Map<string, LedgerAttribution>()
  const first = await landWithLedger(fixture, emptyLedger, { commitGateEnabled: false })
  assert.equal(first.conflict, true)

  resolveRebaseConflict(fixture.worktree, "origin/main", "resolved without gate\n")

  const second = await landWithLedger(fixture, emptyLedger, { commitGateEnabled: false })
  assert.equal(second.ok, true, second.problems.join("\n"))
  assert.equal(refSha(fixture.repo, "refs/land-backup/feature/x"), "")
  assert.equal(readFileSync(join(fixture.repo, "README.md"), "utf8"), "resolved without gate\n")
})
}
