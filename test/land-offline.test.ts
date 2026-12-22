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
import { CachedRemoteStore, RemoteHttpStore } from "../src/index.js"
import { portOf, startBoard, SERVICE_TOKEN } from "./offline-fixtures.js"

/**
 * Proves SRQ-RAT-162 — the ledger of a landing reads the board and the approvals that
 * rattorney queued itself.
 *
 * The cases that name the ledger of the landing:
 * the approval in the outbox is enough, a commit without an approval is not landed, the
 * attribution of a rewritten commit is carried over, and the online landing hands the queued
 * writes over to the board before it publishes.
 */

/** A repository with a remote and a linked worktree that carries a commit. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Build a scratch repository with a remote and a linked worktree. */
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

/** The commit of the worktree of a fixture. */
function tipOf(fixture: Fixture): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.worktree,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** Break the remote of a fixture - it no longer answers. */
function breakRemote(fixture: Fixture): void {
  execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], {
    cwd: fixture.repo,
    env: gitEnvironment(),
  })
}

/** A store with the cache of rattorney, with a board that does not answer. */
function offlineStore(fixture: Fixture): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: "http://127.0.0.1:1", token: SERVICE_TOKEN, timeoutMs: 300 }),
    cacheDir: join(fixture.root, "cache"),
    sessionId: "ses_land_offline",
  })
}

/** Run the command line in the worktree of a fixture. */
async function land(
  fixture: Fixture,
  store: MemoryStore | CachedRemoteStore,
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

test("the approval in the outbox of rattorney is enough for the landing", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  breakRemote(fixture)
  const store = offlineStore(fixture)
  // The board is down: the approval waits in the outbox and the board does not hold it.
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-local",
    sessionId: "ses-local",
  })

  const code = await land(fixture, store, ["--local"])

  assert.equal(code, 0)
  const local = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.equal(local, tip)
})

test("a commit without an approval is not landed", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  breakRemote(fixture)
  const store = offlineStore(fixture)

  const code = await land(fixture, store, ["--local"])

  assert.equal(code, 1)
  const local = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(local, tip)
})

test("the attribution of a rewritten commit is carried over by rattorney itself", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  breakRemote(fixture)
  const store = offlineStore(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-orig",
    sessionId: "ses-orig",
  })
  // The local base branch moves: the rebase rewrites the commit of the branch.
  writeFileSync(join(fixture.repo, "other.txt"), "upstream work\n")
  execFileSync("git", ["add", "other.txt"], { cwd: fixture.repo, env: gitEnvironment() })
  execFileSync("git", ["commit", "-q", "-m", "upstream work"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
  })

  const code = await land(fixture, store, ["--local"])

  assert.equal(code, 0)
  const landed = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(landed, tip, "the rebase rewrote the commit of the branch")
  const recorded = store.listQueuedApprovals().find((entry) => entry.sha === landed)
  assert.equal(recorded?.requestId, "req-orig")
  assert.equal(recorded?.sessionId, "ses-orig")
})

test("a conflict stops the landing and keeps the backup ref", async (t) => {
  const fixture = makeFixture(t)
  breakRemote(fixture)
  const store = offlineStore(fixture)
  const env = gitEnvironment()
  // The base branch and the branch touch the same file in another way.
  writeFileSync(join(fixture.repo, "feature.txt"), "the other work\n")
  execFileSync("git", ["add", "feature.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "other work"], { cwd: fixture.repo, env })
  const tip = tipOf(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, { sha: tip })

  const code = await land(fixture, store, ["--local"])

  assert.equal(code, 1)
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/land-backup"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.match(refs, /refs\/land-backup\/feature\/x/)
})

test("the online landing hands the queued writes over to the board before it publishes", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir: join(fixture.root, "cache"),
    sessionId: "ses_land_replay",
  })

  // The board goes down: the approval waits in the outbox.
  await server.close()
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-replay",
    sessionId: "ses-replay",
  })
  assert.equal(store.listQueuedApprovals().length, 1, "the approval waits in the outbox")

  // The board answers again, and the landing sends the queued write to it.
  const back = await startBoard(board, port)
  t.after(() => back.close())
  const code = await land(fixture, store)

  assert.equal(code, 0)
  const published = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.remote,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.equal(published, tip, "the landing published the branch")
  const approvals = await board.listApprovedCommits(gitCommonDir(fixture.repo))
  assert.equal(approvals.length, 1, "the board holds the approval the outbox held")
  assert.equal(approvals[0]?.requestId, "req-replay")
})

test("the online landing replays queued approvals without triggering bulk snapshot pulls", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir: join(fixture.root, "cache"),
    sessionId: "ses_land_replay_only",
  })

  await server.close()
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-replay-only",
    sessionId: "ses-replay-only",
  })

  // Bulk document list endpoints fail, simulating a huge board exceeding timeout_ms.
  board.listAllMessages = async () => {
    throw new Error("listAllMessages must not block online landing")
  }
  board.listTasks = async () => {
    throw new Error("listTasks must not block online landing")
  }

  const back = await startBoard(board, port)
  t.after(() => back.close())
  const code = await land(fixture, store)

  assert.equal(code, 0)
  const approvals = await board.listApprovedCommits(gitCommonDir(fixture.repo))
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0]?.requestId, "req-replay-only")
})
