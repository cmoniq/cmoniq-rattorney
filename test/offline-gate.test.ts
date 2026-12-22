import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import { gitCommonDir } from "../src/hooks/git.js"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  RequestContractEngine,
  SplitStore,
  bindValidatedApproval,
  createStoreFromConfig,
  gitBuildApprovedTree,
  loadConfig,
  runPostCommitHook,
  runPreCommitHook,
  runPrePushHook,
  unwrapCachedRemoteStore,
} from "../src/index.js"
import {
  SESSION,
  approval,
  git,
  makeClient,
  makeSplitClient,
  scratchDir,
  scratchRepo,
  startBoard,
  task,
} from "./offline-fixtures.js"

/**
 * Proves TST-RAT-132, TST-RAT-133, TST-RAT-134 — local SQLite commit gate & ledger during
 * board outages, health degradation reporting, and explicit offline cache configuration.
 */

test("the approval token lives in local SQLite and never touches the remote board", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeSplitClient(server.url, cacheDir, { value: Date.now() })

  await server.close()
  await store.putApprovalToken(approval("/tmp/simon-offline-repo"))

  assert.equal(await board.getApprovalToken("/tmp/simon-offline-repo"), undefined)
  const localToken = await store.getApprovalToken("/tmp/simon-offline-repo")
  assert.equal(localToken?.id, "token:/tmp/simon-offline-repo")
  assert.deepEqual(localToken?.paths, ["file.txt"])
})

test("the health output names the degradation while the board is down", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putTask(task("task:health:0"))
  await store.sync()

  await server.close()
  await store.putTask({ ...task("task:health:1"), title: "queued while the board was down" })
  const health = await store.health()
  assert.equal(health.ok, false)
  assert.equal(health.backend, "remote-cache")
  assert.match(health.detail ?? "", /offline cache answers/)
  assert.equal(health.offline?.enabled, true)
  assert.equal(health.offline?.degraded, true)
  assert.equal(health.offline?.pendingWrites, 1)
  assert.equal(health.offline?.parkedConflicts, 0)
  assert.ok(health.offline?.cacheDir, "the health output names the cache")
  assert.equal(typeof health.offline?.snapshotAgeSeconds, "number")
  assert.ok((health.offline?.snapshotAgeSeconds ?? -1) >= 0)
})

test("the commit gate and pre-push both succeed from local SQLite while the board is down", async (t) => {
  const cacheDir = scratchDir(t)
  const repo = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeSplitClient(server.url, cacheDir, { value: Date.now() })
  const engine = new RequestContractEngine(store)

  await server.close()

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

  const pre = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 0, pre.stderr)
  git(repo, ["commit", "-m", "add agent.txt", "--", "agent.txt"])
  const post = await runPostCommitHook(store, engine, repo)
  assert.equal(post.exitCode, 0, post.stderr)
  assert.equal(post.conclusion?.requestId, requestId)

  // Local SQLite ledger approves pre-push immediately with zero remote dependency.
  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const initialSha = git(repo, ["rev-parse", "HEAD~1"]).trim()
  git(repo, ["update-ref", "refs/remotes/origin/main", initialSha])
  const allowed = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${headSha} refs/heads/main ${initialSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(allowed.exitCode, 0, allowed.stderr)
  assert.equal(await store.isCommitApproved(gitCommonDir(repo), headSha), true)

  // An unapproved commit is still refused fail-closed even while offline.
  writeFileSync(join(repo, "rogue.txt"), "unapproved\n", "utf8")
  git(repo, ["add", "rogue.txt"])
  git(repo, ["commit", "-m", "rogue commit"])
  const rogueSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const refused = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${rogueSha} refs/heads/main ${headSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(refused.exitCode, 1)
  assert.match(refused.stderr ?? "", /without recorded approval/)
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

  writeFileSync(configFile, JSON.stringify(base), "utf8")
  const plain = loadConfig(env)
  assert.equal(plain.store.offline_cache, undefined, "the offline cache is off unless asked for")
  const plainStore = createStoreFromConfig(plain)
  assert.ok(plainStore instanceof SplitStore)
  assert.ok(plainStore.shared instanceof RemoteHttpStore)
  assert.equal(unwrapCachedRemoteStore(plainStore), undefined)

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
  assert.ok(cached instanceof SplitStore)
  const inner = unwrapCachedRemoteStore(cached)
  assert.ok(inner instanceof CachedRemoteStore, "the flag wraps the shared board leg with the cache")
  assert.equal(inner.layout.root, cacheDir)

  const overridden = loadConfig({
    ...env,
    RATTORNEY_OFFLINE_CACHE: "1",
    RATTORNEY_CACHE_DIR: "/tmp/rattorney-other-cache",
  })
  assert.equal(overridden.store.offline_cache, true)
  assert.equal(overridden.store.cache_dir, "/tmp/rattorney-other-cache")

  assert.throws(() => loadConfig({ ...env, RATTORNEY_OFFLINE_CACHE: "maybe" }), /not a boolean/)
})
