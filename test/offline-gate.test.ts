import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { realpathSync, rmSync, writeFileSync } from "node:fs"
import { BOARD_DOWN_PROCEDURE, gitCommonDir } from "../src/hooks/git.js"
import { bindValidatedApproval, CachedRemoteStore, createContractPublisher, createSessionContractTool, createStoreFromConfig, formatRecoveryAdvice, formatStoreUnavailableRefusal, gitBuildApprovedTree, gitDir, handleRattorneyMcpRequest, type JsonRpcResponse, loadConfig, MemoryStore, outboxKey, type RattorneyMcpDeps, RemoteHttpStore, RequestContractEngine, runPostCommitHook, runPreCommitHook, runPrePushHook, SplitStore, unwrapCachedRemoteStore, WorkEngine } from "../src/index.js"
import { addWorktree, approval, git, makeClient, makeSplitClient, portOf, scratchDir, scratchRepo, SESSION, startBoard, task } from "./offline-fixtures.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { createOpenCodeToolHost } from "@cmoniq/cmoniq-ide-adapter"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

// --- offline-gate.test.ts ---
{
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
  await store.putApprovalToken(approval("/tmp/workspace-offline-repo"))

  assert.equal(await board.getApprovalToken("/tmp/workspace-offline-repo"), undefined)
  const localToken = await store.getApprovalToken("/tmp/workspace-offline-repo")
  assert.equal(localToken?.id, "token:/tmp/workspace-offline-repo")
  assert.deepEqual(localToken?.paths, ["file.txt"])
})

test("the health output names the degradation while the remote server is down", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putTask(task("task:health:0"))
  await store.sync()

  await server.close()
  await store.putTask({ ...task("task:health:1"), title: "queued while the remote server was down" })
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

test("the commit gate and pre-push both succeed from local SQLite while the remote server is down", async (t) => {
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
}

// --- offline-cross-checkout.test.ts ---
{
async function runCliCapturingOutput(argv: string[], store: Parameters<typeof runCli>[1]): Promise<{ code: number; out: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, out: capture.stdout.join("") }
  } finally {
    capture.restore()
  }
}

test("the validation of a worktree binds the approval of the checkout that commits", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-cross")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: SESSION, prompt: "add cross.txt", repo: worktree })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add cross.txt", "expected-result": "cross.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!

  writeFileSync(join(primary, "cross.txt"), "cross\n", "utf8")
  git(primary, ["add", "cross.txt"])

  const { code, out } = await runCliCapturingOutput(
    [
      "request",
      "validation",
      "--session",
      SESSION,
      "--request",
      requestId,
      "--verdict",
      "completed",
      "--expected-result",
      "cross.txt exists",
      "--evidence",
      "the file is written and staged in the checkout that commits",
      "--repo",
      primary,
      "--paths",
      "cross.txt",
    ],
    store,
  )
  assert.equal(code, 0, out)
  assert.match(out, /Commit approval bound for validated request/, out)

  const approval = await store.getApprovalToken(gitDir(primary), false)
  assert.equal(approval?.requestId, requestId)
  assert.deepEqual(approval?.paths, ["cross.txt"])
  assert.equal(await store.getApprovalToken(gitDir(worktree), false), undefined)

  const pre = await runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 0, pre.stderr)

  const messages = await store.listMessagesBySession(SESSION)
  assert.equal(messages.length, 1)
})

test("the refusal names the worktree that holds the approval and the command that binds it", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-recover")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: SESSION, prompt: "add recover.txt", repo: worktree })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add recover.txt", "expected-result": "recover.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  writeFileSync(join(worktree, "recover.txt"), "recover\n", "utf8")
  git(worktree, ["add", "recover.txt"])
  const validatedTree = gitBuildApprovedTree(worktree, ["recover.txt"])
  await engine.recordValidation({
    session: SESSION,
    requestId,
    verdict: "completed",
    expectedResult: "recover.txt exists",
    evidence: "the file is written and staged",
  })
  const bound = await bindValidatedApproval(store, worktree, {
    requestId,
    sessionId: SESSION,
    paths: ["recover.txt"],
    validatedTree,
  })
  assert.equal(bound.approved, true, bound.reason)

  writeFileSync(join(primary, "recover.txt"), "recover\n", "utf8")
  git(primary, ["add", "recover.txt"])
  const pre = await runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 1)
  const refusal = pre.stderr ?? ""
  assert.match(refusal, /There is no approval for this commit/)
  assert.match(refusal, /The way out — the approval of this commit is in another checkout of this repository\./)
  assert.ok(refusal.includes(worktree), "the refusal names the worktree that holds the approval")
  assert.ok(refusal.includes(requestId), "the refusal names the request")
  assert.ok(
    refusal.includes(
      `rattorney request validation --session ${SESSION} --request ${requestId} --verdict completed --repo ${primary} --paths recover.txt`,
    ),
    `the refusal names the command that binds the approval: ${refusal}`,
  )
  assert.doesNotMatch(refusal, /--no-verify/, "the refusal never offers a bypass")
})

test("without an approval elsewhere the refusal explains how to bind one without offering a bypass", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  writeFileSync(join(primary, "lonely.txt"), "lonely\n", "utf8")
  git(primary, ["add", "lonely.txt"])
  const engine = new RequestContractEngine(store)
  const pre = await runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 1)
  const refusal = pre.stderr ?? ""
  assert.match(refusal, /The way out — no approval of another checkout of this repository can be bound/)
  assert.match(refusal, /Looked in the approval slot of every other checkout of this repository/)
  assert.match(refusal, /Bypassing the commit gate is the repository owner's decision/)
  assert.ok(refusal.includes(BOARD_DOWN_PROCEDURE))
  assert.doesNotMatch(refusal, /--no-verify/, "the refusal never offers a bypass")
})

test("no refusal of the commit gate names a bypass the agent may take", () => {
  const texts = [
    formatStoreUnavailableRefusal("pre-commit", new Error("the remote server is unreachable")),
    formatRecoveryAdvice([], { cwd: "/tmp/checkout", stagedPaths: ["a.txt"], sessionId: "ses_1" }),
  ]
  for (const text of texts) {
    assert.doesNotMatch(text, /--no-verify/)
    assert.doesNotMatch(text, /no-verify/)
  }
})

test("a validation without --repo binds the approval of the checkout the command runs in", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-cwd")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: SESSION, prompt: "add cwd.txt", repo: primary })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add cwd.txt", "expected-result": "cwd.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  writeFileSync(join(worktree, "cwd.txt"), "cwd\n", "utf8")
  git(worktree, ["add", "cwd.txt"])

  const before = process.cwd()
  process.chdir(worktree)
  t.after(() => process.chdir(before))
  const { code, out } = await runCliCapturingOutput(
    ["request", "validation", "--session", SESSION, "--request", requestId, "--verdict", "completed",
      "--expected-result", "cwd.txt exists", "--evidence", "staged in the worktree", "--paths", "cwd.txt"],
    store,
  )
  assert.equal(code, 0, out)

  const approval = await store.getApprovalToken(gitDir(worktree), false)
  assert.equal(approval?.requestId, requestId)
  assert.equal(await store.getApprovalToken(gitDir(primary), false), undefined)
})
}

// --- offline-worktree-sync.test.ts ---
{
/**
 * Proves TST-RAT-130, TST-RAT-131, TST-RAT-132 — under SplitStore, session contracts,
 * approvals, and commit ledger share one local SQLite DB across primary & linked worktrees
 * with zero outbox migration, while shared work items sync cleanly across board outages.
 */
function addWorktree(
  t: { after: (fn: () => void) => void },
  primary: string,
  branch: string,
): string {
  const wt = `${primary}-${branch}`
  git(primary, ["worktree", "add", "-b", branch, wt])
  t.after(() => rmSync(wt, { recursive: true, force: true }))
  return realpathSync(wt)
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  if (res.error) return res.error.message
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

test("3A: SplitStore shares local SQLite seamlessly across primary and worktree while the remote server is down", async (t) => {
  const cacheDir = scratchDir(t)
  const dbPath = join(cacheDir, "rattorney.db")
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-3a")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }

  const pluginStore = makeSplitClient(server.url, cacheDir, clock, dbPath)
  await server.close()

  // Session starts in primary, then moves into its worktree after the first prompt — no migration needed.
  const locationRef = { dir: primary }
  const engine = new RequestContractEngine(pluginStore)
  const tool = createSessionContractTool({
    engine,
    store: pluginStore,
    defaultCwd: primary,
  })
  tool.attach?.(
    createOpenCodeToolHost(
      { session: { get: async () => ({ location: { directory: locationRef.dir } }) } },
      primary,
    ),
  )
  const mcpDeps = (): RattorneyMcpDeps => ({
    engine,
    store: pluginStore,
    work: new WorkEngine(pluginStore),
    defaultSession: SESSION,
    repoRoot: locationRef.dir,
    warn: () => {},
  })

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: SESSION,
    prompt: "add worktree file",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  locationRef.dir = worktree

  const readRes = await callMcp(mcpDeps(), "read_request", {
    session: SESSION,
    requests: [{ "requested-action": "add worktree file", "expected-result": "feature.txt exists" }],
  })
  const match = readRes.match(/Request ids:\s*([^\s.,]+)/)
  assert.ok(match?.[1], `expected request id in: ${readRes}`)
  const requestId = match[1]!

  const featureFile = join(worktree, "feature.txt")
  writeFileSync(featureFile, "offline feature\n", "utf8")
  await tool.handle({
    kind: "tool.after",
    ide: "opencode",
    sessionId: SESSION,
    tool: "write",
    path: featureFile,
    result: "",
  })
  git(worktree, ["add", "feature.txt"])

  const valRes = await callMcp(mcpDeps(), "validate_request", {
    session: SESSION,
    request: requestId,
    verdict: "completed",
    "expected-result": "feature.txt exists",
    evidence: "file written and staged",
  })
  assert.match(valRes, /Commit approval bound/, valRes)

  // Separate CLI process opens the same SQLite DB and runs pre-commit, post-commit, and pre-push offline.
  const cliStore = makeSplitClient(server.url, cacheDir, clock, dbPath)
  const cliEngine = new RequestContractEngine(cliStore)
  const pre = await runPreCommitHook(cliStore, cliEngine, worktree, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 0, pre.stderr)

  git(worktree, ["commit", "-m", "add worktree file", "--", "feature.txt"])
  const post = await runPostCommitHook(cliStore, cliEngine, worktree)
  assert.equal(post.exitCode, 0, post.stderr)

  const headSha = git(worktree, ["rev-parse", "HEAD"]).trim()
  const initialSha = git(worktree, ["rev-parse", "HEAD~1"]).trim()
  git(primary, ["update-ref", "refs/remotes/origin/main", initialSha])

  // Session moves back to primary; records and commit ledger are already right there in SQLite.
  locationRef.dir = primary
  const messages = parseMarkedJson(
    await callMcp(mcpDeps(), "list_session_requests", { session: SESSION, full: true }),
  )
  assert.equal(messages.messages.length, 1)
  const thread = JSON.parse(
    await callMcp(mcpDeps(), "get_request_thread", { session: SESSION, request: requestId }),
  )
  assert.equal(thread.chain.length, 1)
  assert.equal(thread.chain[0]?.request?.decision?.kind, "accepted")
  assert.equal(thread.chain[0]?.request?.decision?.commit, headSha)

  // pre-push succeeds immediately from local SQLite even while the remote server stays down.
  assert.equal(await cliStore.isCommitApproved(gitCommonDir(primary), headSha), true)
  const push = await runPrePushHook(
    cliStore,
    worktree,
    `refs/heads/ses-3a ${headSha} refs/heads/main ${initialSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(push.exitCode, 0, push.stderr)
})

test("3B: rattorney sync from primary drains shared work-item writes queued before worktree deletion", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-3b")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  const wtStore = makeSplitClient(server.url, cacheDir, clock)
  const primaryStore = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  await wtStore.putTask(task("task:wt:1"))
  await primaryStore.putTask(task("task:primary:1"))

  git(primary, ["worktree", "remove", "--force", worktree])

  const health = await primaryStore.health()
  assert.equal(health.offline?.pendingWrites, 2)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const cached = unwrapCachedRemoteStore(primaryStore)!
  const report = await cached.sync()
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 2)
  assert.ok(await board.getTask("task:wt:1"))
  assert.ok(await board.getTask("task:primary:1"))
})

test("3B: task conflicts parked after worktree removal remain visible and resolvable from primary", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-3b-conflict")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  await board.putTask({ ...task("task:wt-conflict:1"), title: "initial" })
  const wtStore = makeSplitClient(server.url, cacheDir, clock)
  const rev = (await wtStore.getTask("task:wt-conflict:1"))?.rev
  assert.ok(rev)
  await server.close()

  await wtStore.putTaskIfMatch({ ...task("task:wt-conflict:1"), title: "worktree edit" }, rev)
  git(primary, ["worktree", "remove", "--force", worktree])

  await board.putTaskIfMatch({ ...task("task:wt-conflict:1"), title: "board edit" }, rev)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const primaryStore = makeSplitClient(server2.url, cacheDir, clock)
  const cached = unwrapCachedRemoteStore(primaryStore)!
  const report = await cached.sync()
  assert.equal(report.parked, 1)

  const conflicts = cached.listConflicts()
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0]?.recordId, "task:wt-conflict:1")

  const resolved = await cached.resolveConflict(outboxKey("tasks", "task:wt-conflict:1"), "client")
  assert.equal(resolved.ok, true, resolved.message)
  assert.equal(cached.listConflicts().length, 0)
  assert.equal((await board.getTask("task:wt-conflict:1"))?.value.title, "worktree edit")
})

test("the contract state publishes offline=true while the remote server is down and clears it on reconnect", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)

  const stateDir = scratchDir(t)
  const service = await startFakeService(t, stateDir)

  const engine = new RequestContractEngine(store)
  const publisher = createContractPublisher({
    engine,
    store,
    program: "opencode",
    env: serviceEnv(stateDir),
    timeoutMs: 10_000,
  })
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: primary,
    publishContract: async (_ide, sessionId, input) => {
      await publisher.publish(sessionId, input)
    },
  })

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: SESSION,
    prompt: "online turn",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const onlineCount = service.publications.length
  assert.ok(onlineCount >= 1)
  assert.equal(service.publications.at(-1)?.value.offline, undefined)
  assert.equal(service.publications.at(-1)?.value.offlineSince, undefined)

  // Board goes offline: shared leg detects outage and contract publisher sets offline=true + offlineSince.
  await server.close()
  await store.listTasks()
  await publisher.publish(SESSION)
  const offlineCount = service.publications.length
  assert.ok(offlineCount > onlineCount, `expected offline publish to reach service (count=${offlineCount})`)
  assert.equal(service.publications.at(-1)?.value.offline, true)
  assert.equal(typeof service.publications.at(-1)?.value.offlineSince, "string")

  // Board comes back and latch expires: next board check clears offline and offlineSince automatically.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000
  await store.listTasks()
  await publisher.publish(SESSION)
  const reconnectedCount = service.publications.length
  assert.ok(reconnectedCount > offlineCount, `expected reconnect publish to reach service (count=${reconnectedCount})`)
  assert.equal(service.publications.at(-1)?.value.offline, undefined)
  assert.equal(service.publications.at(-1)?.value.offlineSince, undefined)
})
}
