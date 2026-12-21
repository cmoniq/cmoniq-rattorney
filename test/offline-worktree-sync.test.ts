import test from "node:test"
import assert from "node:assert/strict"
import { realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { gitCommonDir } from "../src/hooks/git.js"
import { createOpenCodeToolHost } from "@cmoniq/cmoniq-ide-adapter"
import {
  CachedRemoteStore,
  createContractPublisher,
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  outboxKey,
  RemoteHttpStore,
  RequestContractEngine,
  resolveCheckoutKey,
  runInCheckout,
  runPostCommitHook,
  runPreCommitHook,
  runPrePushHook,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import {
  SESSION,
  SERVICE_TOKEN,
  git,
  ledger,
  message,
  portOf,
  scratchDir,
  scratchRepo,
  startBoard,
  task,
} from "./offline-fixtures.js"
import { startFakeService } from "./service-fixtures.js"

/** Create a linked git worktree beside a scratch primary repository.
 * Proves TST-RAT-130, TST-RAT-131, TST-RAT-132 — the system requirements whose proof this suite carries.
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

/** Build an unpinned CachedRemoteStore (real production routing, no test checkoutKey pin). */
function makeUnpinnedStore(url: string, cacheDir: string, clock: { value: number }): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
  })
}

test("3A: session contract tool + MCP approve commits in the worktree locker so pre-commit finds it offline", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-3a")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  // Plugin store starts outside the worktree (simulating OpenCode server cwd).
  const pluginStore = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  // Session starts in primary checkout, then moves into its worktree after the first prompt.
  const locationRef = { dir: primary }
  const engine = new RequestContractEngine(pluginStore)
  const tool = createSessionContractTool({
    engine,
    store: pluginStore,
    defaultCwd: primary,
    migrateSessionRecords: (fromDir, toDir, sessionId) => {
      pluginStore.migrateSessionOutbox(fromDir, toDir, sessionId)
    },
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
  pluginStore.migrateSessionOutbox(primary, worktree, SESSION)

  const readRes = await runInCheckout(worktree, () =>
    callMcp(mcpDeps(), "read_request", {
      session: SESSION,
      requests: [{ "requested-action": "add worktree file", "expected-result": "feature.txt exists" }],
    }),
  )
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

  const valRes = await runInCheckout(worktree, () =>
    callMcp(mcpDeps(), "validate_request", {
      session: SESSION,
      request: requestId,
      verdict: "completed",
      "expected-result": "feature.txt exists",
      evidence: "file written and staged",
    }),
  )
  assert.match(valRes, /Commit approval bound/, valRes)

  // CLI hooks run inside the worktree with a fresh store instance (Locker B).
  const cliStore = makeUnpinnedStore(server.url, cacheDir, clock)
  const cliEngine = new RequestContractEngine(cliStore)
  const pre = await runInCheckout(worktree, () =>
    runPreCommitHook(cliStore, cliEngine, worktree, { RATTORNEY_SESSION_ID: SESSION }),
  )
  assert.equal(pre.exitCode, 0, pre.stderr)

  git(worktree, ["commit", "-m", "add worktree file", "--", "feature.txt"])
  const post = await runInCheckout(worktree, () => runPostCommitHook(cliStore, cliEngine, worktree))
  assert.equal(post.exitCode, 0, post.stderr)

  // Session moves back to primary after landing; migrated record reflects the post-commit accepted state.
  locationRef.dir = primary
  pluginStore.migrateSessionOutbox(worktree, primary, SESSION)
  const headSha = git(worktree, ["rev-parse", "HEAD"]).trim()
  const messages = parseMarkedJson(
    await runInCheckout(primary, () => callMcp(mcpDeps(), "list_session_requests", { session: SESSION, full: true })),
  )
  assert.equal(messages.messages.length, 1)
  const thread = JSON.parse(
    await runInCheckout(primary, () => callMcp(mcpDeps(), "get_request_thread", { session: SESSION, request: requestId })),
  )
  assert.equal(thread.chain.length, 1)
  assert.equal(thread.chain[0]?.request?.decision?.kind, "accepted")
  assert.equal(thread.chain[0]?.request?.decision?.commit, headSha)

  // When the board returns, sync from primary replays conclusion and ledger entry cleanly.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const primarySyncStore = makeUnpinnedStore(server2.url, cacheDir, clock)
  const report = await runInCheckout(primary, () =>
    primarySyncStore.sync({ repoKeys: [gitCommonDir(primary)] }),
  )
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(await board.isCommitApproved(gitCommonDir(primary), headSha), true)
})

test("3B: rattorney sync from primary drains outboxes left behind by deleted worktrees", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-3b")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  const wtStore = makeUnpinnedStore(server.url, cacheDir, clock)
  const primaryStore = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  // Queue writes in the worktree locker (Locker B) and in the primary locker (Locker C).
  writeFileSync(join(worktree, "done.txt"), "landed\n", "utf8")
  git(worktree, ["add", "done.txt"])
  git(worktree, ["commit", "-m", "offline work"])
  const commitSha = git(worktree, ["rev-parse", "HEAD"]).trim()
  const commitTree = git(worktree, ["rev-parse", `${commitSha}^{tree}`]).trim()
  const initialSha = git(worktree, ["rev-parse", "HEAD~1"]).trim()

  await runInCheckout(worktree, async () => {
    await wtStore.putMessage({
      ...message("msg:wt:1", "worktree prompt"),
      requests: [{ id: "msg:wt:1_r1", state: "open", reading: { "requested-action": "work" } }],
    })
    await wtStore.putTask(task("task:wt:1"))
    await wtStore.recordApprovedCommit({
      ...ledger(commitSha, commitTree),
      repo: gitCommonDir(worktree),
      id: `commit:${gitCommonDir(worktree)}:${commitSha}`,
      requestId: "msg:wt:1_r1",
      sessionId: SESSION,
    })
  })
  await runInCheckout(primary, () => primaryStore.putTask(task("task:primary:1")))

  // Fast-forward local main and delete the worktree (exactly what rattorney land --offline does).
  git(primary, ["update-ref", "refs/heads/main", commitSha])
  git(primary, ["worktree", "remove", "--force", worktree])

  // Health from primary reports queued writes from both primary and the deleted worktree.
  const health = await runInCheckout(primary, () => primaryStore.health())
  assert.equal(health.offline?.pendingWrites, 4)

  // Board returns; sync runs from primary checkout alone and drains all lockers.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await runInCheckout(primary, () =>
    primaryStore.sync({ repoKeys: [gitCommonDir(primary)] }),
  )
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 4)

  // Conclusion was replayed before the ledger entry that depends on it.
  const reqIdx = report.outcomes.findIndex((o) => o.recordId === "msg:wt:1")
  const ledgerIdx = report.outcomes.findIndex((o) => o.db === "approvals")
  assert.ok(reqIdx >= 0 && ledgerIdx > reqIdx, "conclusion must replay before its ledger entry")

  // Every record reached the board and pre-push now succeeds.
  assert.ok(await board.getTask("task:wt:1"))
  assert.ok(await board.getTask("task:primary:1"))
  git(primary, ["update-ref", "refs/remotes/origin/main", initialSha])
  const push = await runInCheckout(primary, () =>
    runPrePushHook(
      primaryStore,
      primary,
      `refs/heads/main ${commitSha} refs/heads/main ${initialSha}\n`,
      { RATTORNEY_SESSION_ID: SESSION },
    ),
  )
  assert.equal(push.exitCode, 0, push.stderr)
})

test("3B: conflicts parked in a deleted worktree locker remain visible and resolvable from primary", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-3b-conflict")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  await board.putMessage(message("msg:wt-conflict:1", "initial"))
  const wtStore = makeUnpinnedStore(server.url, cacheDir, clock)
  const rev = (await runInCheckout(worktree, () => wtStore.getMessage("msg:wt-conflict:1")))?.rev
  assert.ok(rev)
  await server.close()

  // Divergent edit inside the worktree, then delete the worktree.
  await runInCheckout(worktree, () =>
    wtStore.putMessageIfMatch(message("msg:wt-conflict:1", "worktree edit"), rev),
  )
  assert.notEqual(resolveCheckoutKey(worktree), resolveCheckoutKey(primary))
  git(primary, ["worktree", "remove", "--force", worktree])

  // Board moves ahead while offline.
  await board.putMessageIfMatch(message("msg:wt-conflict:1", "board edit"), rev)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const primaryStore = makeUnpinnedStore(server2.url, cacheDir, clock)
  const report = await runInCheckout(primary, () => primaryStore.sync({ repoKeys: [] }))
  assert.equal(report.parked, 1)

  const conflicts = runInCheckout(primary, () => primaryStore.listConflicts())
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0]?.recordId, "msg:wt-conflict:1")

  const resolved = await runInCheckout(primary, () =>
    primaryStore.resolveConflict(outboxKey("requests", "msg:wt-conflict:1"), "client"),
  )
  assert.equal(resolved.ok, true, resolved.message)
  assert.equal(runInCheckout(primary, () => primaryStore.listConflicts()).length, 0)
  assert.equal((await board.getMessage("msg:wt-conflict:1"))?.value.prompt, "worktree edit")
})

test("the contract state publishes offline=true while the board is down and clears it on reconnect", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeUnpinnedStore(server.url, cacheDir, clock)

  // The attorney publishes the state of the session to the service of the machine: the test
  // gives it one that records what it receives.
  const stateDir = scratchDir(t)
  const service = await startFakeService(t, stateDir)
  const before = process.env.RIZZSTRUCTIONS_STATE_DIR
  process.env.RIZZSTRUCTIONS_STATE_DIR = stateDir
  t.after(() => {
    if (before === undefined) delete process.env.RIZZSTRUCTIONS_STATE_DIR
    else process.env.RIZZSTRUCTIONS_STATE_DIR = before
  })

  const engine = new RequestContractEngine(store)
  const publisher = createContractPublisher({ engine, store, program: "opencode" })
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: primary,
    publishContract: async (_ide, sessionId, input) => {
      await publisher.publish(sessionId, input)
    },
  })

  // Online: offline flag stays absent.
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
  assert.equal(service.publications.at(-1)?.value.offline, undefined)

  // Board goes offline: next publish detects outage and sets offline=true.
  await server.close()
  await runInCheckout(primary, () => publisher.publish(SESSION))
  assert.equal(service.publications.at(-1)?.value.offline, true)

  // Even after the 30s offline latch expires while the board stays down, publish re-trips it.
  clock.value += 60_000
  await runInCheckout(primary, () => publisher.publish(SESSION))
  assert.equal(service.publications.at(-1)?.value.offline, true)

  // Board comes back and latch expires: next publish clears offline automatically.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000
  await runInCheckout(primary, () => publisher.publish(SESSION))
  assert.equal(service.publications.at(-1)?.value.offline, undefined)
})
