import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CachedRemoteStore,
  MemoryStore,
  RECORD_SCHEMA_VERSION,
  RemoteHttpStore,
  STATE_WORKING,
  startRattorneyHttpServer,
  type ApprovalToken,
  type CommitLedgerEntry,
  type Incident,
  type Memory,
  type MessageRecord,
  type RattorneyHttpServer,
  type Task,
} from "../src/index.js"

export const SERVICE_TOKEN = "offline-test-token"
export const SESSION = "ses_offline_test"
export const REPO = "/tmp/simon-offline-test"
export const AT = "2026-12-02T20:00:00.000Z"

/**
 * A scratch directory for the cache of one test.
 *
 * The cache is the deliverable of the offline mode, so every test gets its own: a test
 * that shares the cache with another test shares the state of the board with it.
 */
export function scratchDir(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-offline-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The port the service listens on - the board has to come back on the same one. */
export function portOf(url: string): number {
  return Number(new URL(url).port)
}

/** A git command in a scratch repository. */
export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A scratch git repository with one commit - the ground the commit gate works on. */
export function scratchRepo(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-offline-repo-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test User"])
  git(dir, ["config", "user.email", "test@localhost"])
  // The hooks of the gate are called directly - the global hooks path would run them twice.
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

/** Start the board - the mock of the service, with its own database in memory. */
export async function startBoard(board: MemoryStore, port = 0): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store: board,
    token: SERVICE_TOKEN,
    host: "127.0.0.1",
    port,
    defaultSession: SESSION,
  })
}

/**
 * A linked worktree beside a scratch primary repository.
 *
 * The worktree is the second checkout of one repository: the approval of a session lives in
 * the slot of its own checkout, and the tests need both to see that.
 */
export function addWorktree(
  t: { after: (fn: () => void) => void },
  primary: string,
  branch: string,
): string {
  const wt = `${primary}-${branch}`
  git(primary, ["worktree", "add", "-b", branch, wt])
  t.after(() => rmSync(wt, { recursive: true, force: true }))
  return realpathSync(wt)
}

/**
 * A store with the production routing: the slot of a checkout is the one of its own git
 * directory, and the active checkout decides where the records are read and written.
 */
export function makeUnpinnedStore(url: string, cacheDir: string, clock: { value: number }): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
  })
}

/**
 * The client of the board, with the cache in front of it.
 *
 * The clock is under the control of the test: the store keeps answering from the cache
 * for half a minute after an outage, and a test must not wait half a minute for the latch
 * to expire.
 */
export function makeClient(url: string, cacheDir: string, clock: { value: number }): CachedRemoteStore {
  const remote = new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 })
  return new CachedRemoteStore({
    remote,
    cacheDir,
    checkoutKey: "checkout-offline-test",
    sessionId: SESSION,
    now: () => new Date(clock.value),
  })
}

/** A request contract record - the fixtures are fixed, so two of them can be equal. */
export function message(id: string, prompt: string): MessageRecord {
  return {
    id,
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    session: SESSION,
    received: AT,
    stamp: AT,
    state: STATE_WORKING,
    prompt,
    requests: [],
    updatedAt: AT,
  }
}

/** A task of the work database. */
export function task(id: string): Task {
  return {
    id,
    schemaVersion: 1,
    type: "task",
    title: "the offline task",
    status: "open",
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "the body",
    createdAt: AT,
    updatedAt: AT,
  }
}

/** An incident of the work database. */
export function incident(id: string): Incident {
  return {
    id,
    schemaVersion: 1,
    type: "incident",
    title: "the offline incident",
    severity: "low",
    status: "open",
    project: "rattorney",
    remediationTaskIds: [],
    requestIds: [],
    commits: [],
    createdAt: AT,
    updatedAt: AT,
  }
}

/** A memory - the database of the memories, which is create-only. */
export function memory(id: string): Memory {
  return {
    id,
    schemaVersion: 1,
    type: "memory",
    title: "the offline memory",
    date: "2026-12-02",
    tags: ["offline"],
    body: "the body of the memory",
    createdAt: AT,
  }
}

/** An entry of the ledger of the commits. */
export function ledger(sha: string, tree = `tree-${sha}`): CommitLedgerEntry {
  return {
    id: `commit:${REPO}:${sha}`,
    schemaVersion: 1,
    type: "commit-ledger",
    repo: REPO,
    sha,
    tree,
    approvedAt: AT,
  }
}

/** An approval token of a repository. */
export function approval(repo: string): ApprovalToken {
  return {
    id: `token:${repo}`,
    schemaVersion: 1,
    type: "approval-token",
    repo,
    tree: "tree-1",
    paths: ["file.txt"],
    createdAt: AT,
  }
}
