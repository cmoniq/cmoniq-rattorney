import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { gitCommonDir } from "../src/hooks/git-checkout.js"
import { MemoryStore } from "../src/store/memory.js"
import { CachedRemoteStore, RemoteHttpStore, SplitStore, SqliteStore } from "../src/index.js"
import { SERVICE_TOKEN } from "./offline-fixtures.js"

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
