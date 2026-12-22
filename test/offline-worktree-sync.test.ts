import test from "node:test"
import assert from "node:assert/strict"
import { realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { gitCommonDir } from "../src/hooks/git.js"
import { createOpenCodeToolHost } from "@cmoniq/cmoniq-ide-adapter"
import {
  createContractPublisher,
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  outboxKey,
  RequestContractEngine,
  runPostCommitHook,
  runPreCommitHook,
  runPrePushHook,
  unwrapCachedRemoteStore,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import {
  SESSION,
  git,
  makeSplitClient,
  portOf,
  scratchDir,
  scratchRepo,
  startBoard,
  task,
} from "./offline-fixtures.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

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

test("3A: SplitStore shares local SQLite seamlessly across primary and worktree while the board is down", async (t) => {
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

  // pre-push succeeds immediately from local SQLite even while the board stays down.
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

test("the contract state publishes offline=true while the board is down and clears it on reconnect", async (t) => {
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
