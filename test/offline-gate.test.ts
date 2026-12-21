import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import { BOARD_DOWN_PROCEDURE, gitCommonDir } from "../src/hooks/git.js"
import {
  CachedRemoteStore,
  MemoryStore,
  RequestContractEngine,
  bindValidatedApproval,
  createStoreFromConfig,
  gitBuildApprovedTree,
  loadConfig,
  runPostCommitHook,
  runPreCommitHook,
  runPrePushHook,
} from "../src/index.js"
import {
  AT,
  REPO,
  SESSION,
  SERVICE_TOKEN,
  approval,
  git,
  ledger,
  makeClient,
  message,
  portOf,
  scratchDir,
  scratchRepo,
  startBoard,
} from "./offline-fixtures.js"
/**
 * Proves TST-RAT-132, TST-RAT-133, TST-RAT-134 — the system requirements whose proof this suite carries.
 */



test("a queued ledger entry does not satisfy the ledger of the board - the push stays fail-closed", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  // The board knows one entry of the ledger, and the client learns it.
  await board.recordApprovedCommit(ledger("sha-known"))
  await store.listApprovedCommits(REPO)
  await server.close()

  // The client queues an entry while the board is down.
  await store.recordApprovedCommit(ledger("sha-queued"))
  assert.equal(await store.isCommitApproved(REPO, "sha-known"), true)
  assert.equal(
    await store.isCommitApproved(REPO, "sha-queued"),
    false,
    "the queued entry is not on the board yet - the push stays fail-closed",
  )
  assert.equal(await store.isTreeApproved(REPO, "tree-sha-queued"), false)
})

test("the offline approval lives in the cache, the board's live approval is never written", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()
  await store.putApprovalToken(approval("/tmp/simon-offline-repo"))

  // The board holds no token: the offline flow never writes the live approval.
  assert.equal(await board.getApprovalToken("/tmp/simon-offline-repo"), undefined)
  // The cache holds it.
  const cached = await store.getApprovalToken("/tmp/simon-offline-repo")
  assert.equal(cached?.id, "token:/tmp/simon-offline-repo")
  assert.deepEqual(cached?.paths, ["file.txt"])
})

test("the health output names the degradation while the board is down", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  // The online phase: the sync pulls the board, so the snapshot carries its age.
  await store.putMessage(message("msg:health:0", "written while the board was up"))
  await store.sync({ repoKeys: [] })

  await server.close()
  await store.putMessage(message("msg:health:1", "queued while the board was down"))
  const health = await store.health()
  assert.equal(health.ok, false)
  assert.equal(health.backend, "remote-cache")
  assert.match(health.detail ?? "", /offline cache answers/)
  assert.equal(health.offline?.enabled, true)
  assert.equal(health.offline?.degraded, true)
  assert.equal(health.offline?.pendingWrites, 1)
  assert.equal(health.offline?.parkedConflicts, 0)
  assert.ok(health.offline?.cacheDir, "the health output names the cache")
  assert.equal(
    typeof health.offline?.snapshotAgeSeconds,
    "number",
    "the health output names the age of the snapshot",
  )
  assert.ok((health.offline?.snapshotAgeSeconds ?? -1) >= 0, "the age of the snapshot is not negative")
})

test("the commit gate approves against the local approval while the board is down, and the push stays fail-closed", async (t) => {
  const cacheDir = scratchDir(t)
  const repo = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })
  const engine = new RequestContractEngine(store)

  // The board goes down before the work starts.
  await server.close()

  // A validated request is the approval: it binds the tree and the paths.
  await engine.recordPrompt({ session: SESSION, prompt: "add agent.txt", repo })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add agent.txt", "expected-result": "agent.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  await engine.recordWrittenPaths(SESSION, ["agent.txt"])
  writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  const validatedTree = gitBuildApprovedTree(repo, ["agent.txt"])
  await engine.recordValidation({
    session: SESSION,
    requestId,
    verdict: "completed",
    expectedResult: "agent.txt exists",
    evidence: "the file holds the content",
  })
  const bound = await bindValidatedApproval(store, repo, {
    requestId,
    sessionId: SESSION,
    paths: ["agent.txt"],
    validatedTree,
  })
  assert.equal(bound.approved, true, bound.reason)

  // The gate finds the approval in the cache: the commit is approved locally.
  const pre = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 0, pre.stderr)
  git(repo, ["commit", "-m", "add agent.txt", "--", "agent.txt"])
  const post = await runPostCommitHook(store, engine, repo)
  assert.equal(post.exitCode, 0, post.stderr)
  assert.equal(post.conclusion?.requestId, requestId)

  // The push stays fail-closed: the ledger entry is not on the board yet.
  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const initialSha = git(repo, ["rev-parse", "HEAD~1"]).trim()
  git(repo, ["update-ref", "refs/remotes/origin/main", initialSha])
  const refused = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${headSha} refs/heads/main ${initialSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(refused.exitCode, 1)
  assert.ok(
    (refused.stderr ?? "").includes(BOARD_DOWN_PROCEDURE),
    "the refusal names the offline recovery procedure",
  )

  // The board comes back: the sync hands the conclusion and the ledger entry over.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync({ repoKeys: [gitCommonDir(repo)] })
  assert.equal(report.parked, 0)
  assert.equal(report.pending, 0)
  assert.equal(store.outbox.list().length, 0)
  const ledgerEntries = await board.listApprovedCommits(gitCommonDir(repo))
  assert.ok(
    ledgerEntries.some((entry) => entry.sha === headSha),
    "the ledger entry of the offline commit reached the board",
  )

  // Now the push is allowed: the board holds the ledger entry.
  const allowed = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${headSha} refs/heads/main ${initialSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(allowed.exitCode, 0, allowed.stderr)
})

test("the offline mode is explicit in the configuration, and the environment overrides it", async (t) => {
  const configDir = scratchDir(t)
  const cacheDir = scratchDir(t)
  const env = { RATTORNEY_CONFIG_DIR: configDir }
  const configFile = join(configDir, "config.json")
  const base = {
    store: {
      backend: "remote",
      remote_url: "http://127.0.0.1:8787",
      api_token: "secret",
    },
  }

  // The default is unchanged: no flag, no cache - the client of the board is the plain one.
  writeFileSync(configFile, JSON.stringify(base), "utf8")
  const plain = loadConfig(env)
  assert.equal(plain.store.offline_cache, undefined, "the offline cache is off unless it is asked for")
  assert.ok(
    !(createStoreFromConfig(plain) instanceof CachedRemoteStore),
    "the default store is the plain client of the board",
  )

  // The flag turns it on, and the cache directory is explicit.
  writeFileSync(
    configFile,
    JSON.stringify({
      store: { ...base.store, offline_cache: true, cache_dir: cacheDir },
    }),
    "utf8",
  )
  const enabled = loadConfig(env)
  assert.equal(enabled.store.offline_cache, true)
  assert.equal(enabled.store.cache_dir, cacheDir)
  const cached = createStoreFromConfig(enabled)
  assert.ok(cached instanceof CachedRemoteStore, "the flag builds the store with the cache")
  assert.equal((cached as CachedRemoteStore).layout.root, cacheDir)

  // The environment overrides the file.
  const overridden = loadConfig({
    ...env,
    RATTORNEY_OFFLINE_CACHE: "1",
    RATTORNEY_CACHE_DIR: "/tmp/rattorney-other-cache",
  })
  assert.equal(overridden.store.offline_cache, true)
  assert.equal(overridden.store.cache_dir, "/tmp/rattorney-other-cache")

  // A flag that names something else is a mistake, not a fallback.
  assert.throws(
    () => loadConfig({ ...env, RATTORNEY_OFFLINE_CACHE: "maybe" }),
    /not a boolean/,
    "a broken flag is refused instead of silently keeping the gate closed",
  )
})
