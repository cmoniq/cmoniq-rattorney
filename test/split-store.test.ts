import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitCommonDir } from "../src/hooks/git.js"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  RequestContractEngine,
  SnapshotCache,
  SplitStore,
  SqliteStore,
  StoreUnavailableError,
  bindValidatedApproval,
  gitBuildApprovedTree,
  runCli,
  runPostCommitHook,
  runPreCommitHook,
  runPrePushHook,
  unwrapCachedRemoteStore,
} from "../src/index.js"
import {
  REPO,
  SESSION,
  SERVICE_TOKEN,
  git,
  incident,
  ledger,
  makeSplitClient,
  memory,
  message,
  portOf,
  scratchDir,
  scratchRepo,
  startBoard,
  task,
} from "./offline-fixtures.js"

/**
 * Proves Bucket B (SRQ-RAT-128, SRQ-RAT-130, SRQ-RAT-132, SRQ-RAT-162):
 * session request contracts, approval tokens, and the commit ledger always live in local
 * SQLite while tasks, incidents, and memories live on the shared board (or its offline cache).
 */

test("SplitStore routes requests, tokens, and ledger locally even when the shared board is completely down", async (t) => {
  const dir = scratchDir(t)
  const repo = scratchRepo(t)
  const local = new SqliteStore({ path: join(dir, "local.db") })
  t.after(() => local.close())
  const deadRemote = new RemoteHttpStore({ url: "http://127.0.0.1:1", token: SERVICE_TOKEN, timeoutMs: 300 })
  const store = new SplitStore({ local, shared: deadRemote })
  const engine = new RequestContractEngine(store)

  // Shared work items fail with StoreUnavailableError when remote is down without cache.
  await assert.rejects(() => store.listTasks(), StoreUnavailableError)

  // Meanwhile the full request-contract + commit-gate + pre-push lifecycle runs 100% locally.
  await engine.recordPrompt({ session: SESSION, prompt: "add split.txt", repo })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add split.txt", "expected-result": "split.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  await engine.recordWrittenPaths(SESSION, ["split.txt"])
  writeFileSync(join(repo, "split.txt"), "local sqlite wins\n", "utf8")
  git(repo, ["add", "split.txt"])
  const validatedTree = gitBuildApprovedTree(repo, ["split.txt"])
  await engine.recordValidation({
    session: SESSION,
    requestId,
    verdict: "completed",
    expectedResult: "split.txt exists",
    evidence: "split.txt staged",
  })
  const bound = await bindValidatedApproval(store, repo, {
    requestId,
    sessionId: SESSION,
    paths: ["split.txt"],
    validatedTree,
  })
  assert.equal(bound.approved, true, bound.reason)

  const pre = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 0, pre.stderr)
  git(repo, ["commit", "-m", "add split.txt", "--", "split.txt"])
  const post = await runPostCommitHook(store, engine, repo)
  assert.equal(post.exitCode, 0, post.stderr)
  assert.equal(post.conclusion?.requestId, requestId)

  // pre-push succeeds immediately from local SQLite — zero board dependency!
  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const initialSha = git(repo, ["rev-parse", "HEAD~1"]).trim()
  git(repo, ["update-ref", "refs/remotes/origin/main", initialSha])
  const push = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${headSha} refs/heads/main ${initialSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(push.exitCode, 0, push.stderr)
  assert.equal(await local.isCommitApproved(gitCommonDir(repo), headSha), true)
})

test("SplitStore migrates legacy cached snapshot ledgers and pending outbox approvals/requests once into SQLite", async (t) => {
  const dir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())

  const cached = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir: dir,
    sessionId: SESSION,
  })

  // Seed a legacy snapshot_ledger row (from pre-SplitStore snapshot.db).
  const snapshot = new SnapshotCache(cached.layout.snapshotDir)
  snapshot.writeLedger(REPO, [ledger("sha-from-snapshot", "tree-from-snapshot")])
  snapshot.close()

  // Seed legacy shared outbox approvals + requests entries AND a legacy per-checkout outbox entry.
  const sharedApprovalsDir = join(cached.layout.snapshotDir, "outbox", "approvals")
  const sharedRequestsDir = join(cached.layout.snapshotDir, "outbox", "requests")
  const legacyCheckoutDir = join(dir, "checkouts", "deadbeef1234", "outbox", "approvals")
  mkdirSync(sharedApprovalsDir, { recursive: true })
  mkdirSync(sharedRequestsDir, { recursive: true })
  mkdirSync(legacyCheckoutDir, { recursive: true })

  writeFileSync(
    join(sharedApprovalsDir, "shared-approval.json"),
    JSON.stringify({ db: "approvals", state: "pending", latest: ledger("sha-from-shared-outbox") }),
    "utf8",
  )
  writeFileSync(
    join(legacyCheckoutDir, "wt-approval.json"),
    JSON.stringify({ db: "approvals", state: "pending", latest: ledger("sha-from-wt-outbox") }),
    "utf8",
  )
  writeFileSync(
    join(sharedRequestsDir, "shared-req.json"),
    JSON.stringify({ db: "requests", state: "pending", latest: message("msg:legacy:1", "legacy prompt") }),
    "utf8",
  )

  const local = new SqliteStore({ path: join(dir, "migrated.db") })
  t.after(() => local.close())
  const split = new SplitStore({ local, shared: cached })

  // First local query triggers one-time idempotent migration into SQLite.
  assert.equal(await split.isCommitApproved(REPO, "sha-from-snapshot"), true)
  assert.equal(await split.isTreeApproved(REPO, "tree-from-snapshot"), true)
  assert.equal(await split.isCommitApproved(REPO, "sha-from-shared-outbox"), true)
  assert.equal(await split.isCommitApproved(REPO, "sha-from-wt-outbox"), true)
  assert.equal((await split.getMessage("msg:legacy:1"))?.value.prompt, "legacy prompt")

  // Legacy snapshot ledger rows and legacy outbox files are cleaned up after migration.
  assert.equal(cached.snapshot.readAllLegacyLedgers().size, 0)
  assert.equal(existsSync(join(sharedApprovalsDir, "shared-approval.json")), false)
  assert.equal(existsSync(join(legacyCheckoutDir, "wt-approval.json")), false)
  assert.equal(existsSync(join(sharedRequestsDir, "shared-req.json")), false)
})

test("SplitStore routes tasks/incidents/memories through CachedRemoteStore and supports CLI rattorney sync", async (t) => {
  const dir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, dir, clock)
  const cached = unwrapCachedRemoteStore(store)
  assert.ok(cached instanceof CachedRemoteStore)

  await server.close()

  // Local message stays in SQLite (never queued in remote outbox); shared items queue in outbox.
  await store.putMessage(message("msg:local-only:1", "local only"))
  await store.putTask(task("task:split:1"))
  await store.putIncident(incident("inc:split:1"))
  await store.putMemory(memory("mem_2026-12-22_split"))

  assert.equal(store.degraded, true)
  const health = await store.health()
  assert.equal(health.ok, false)
  assert.equal(health.local?.ok, true)
  assert.equal(health.local?.backend, "sqlite")
  assert.equal(health.offline?.pendingWrites, 3, "only tasks, incidents, and memories wait in the board outbox")

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  const code = await runCli(["sync"], store)
  assert.equal(code, 0)
  assert.equal(store.degraded, false)
  assert.ok(await board.getTask("task:split:1"))
  assert.ok(await board.getIncident("inc:split:1"))
  assert.ok(await board.getMemory("mem_2026-12-22_split"))
  assert.equal(await board.getMessage("msg:local-only:1"), undefined, "requests never replicate to the remote board")
})
