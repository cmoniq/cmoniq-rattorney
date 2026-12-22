import test from "node:test"
import assert from "node:assert/strict"
import { realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  RequestContractEngine,
  createSessionContractTool,
  runInCheckout,
  runPostCommitHook,
  runPreCommitHook,
  validateAndApproveRequest,
} from "../src/index.js"
import {
  SESSION,
  SERVICE_TOKEN,
  git,
  portOf,
  scratchDir,
  scratchRepo,
  startBoard,
} from "./offline-fixtures.js"

/**
 * Proves t-4e07b4 (inc:2026-12-15-the-write-gate-refuses-every-change-after-the-first-validation-of-a-message):
 * on a multi-request message [r1, r2], validating and committing r1 leaves r2 open and keeps the
 * write gate open across engine, session-contract hook, and checkout transitions (including offline
 * worktree removal); and validating r2 without an explicit requestId binds the commit approval to r2.
 */
function addWorktree(t: { after: (fn: () => void) => void }, primary: string, branch: string): string {
  const wt = `${primary}-${branch}`
  git(primary, ["worktree", "add", "-b", branch, wt])
  t.after(() => rmSync(wt, { recursive: true, force: true }))
  return realpathSync(wt)
}

test("multi-request write gate stays open for r2 after r1 validates and commits across worktree and primary", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-multi-r1-r2")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
    autoSync: false,
  })
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: worktree,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })

  // Record a multi-request prompt and reading [r1, r2] in the worktree (offline, exercising shared outbox too).
  await server.close()
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: SESSION,
    prompt: "1B, 2B",
    origin: "user",
    cwd: worktree,
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await runInCheckout(worktree, () =>
    engine.recordReading({
      session: SESSION,
      requests: [
        { "requested-action": "deliver part 1", "expected-result": "part1.txt exists" },
        { "requested-action": "deliver part 2", "expected-result": "part2.txt exists" },
      ],
    }),
  )
  assert.equal(reading.ok, true, reading.message)
  const [r1, r2] = reading.raisedIds ?? []
  assert.ok(r1 && r2)

  // Complete, validate, and commit r1.
  const file1 = join(worktree, "part1.txt")
  writeFileSync(file1, "part 1\n", "utf8")
  await tool.handle({
    kind: "tool.after",
    ide: "opencode",
    sessionId: SESSION,
    tool: "write",
    path: file1,
    cwd: worktree,
    result: "",
  })
  git(worktree, ["add", "part1.txt"])
  const val1 = await runInCheckout(worktree, () =>
    validateAndApproveRequest(engine, store, {
      session: SESSION,
      requestId: r1,
      verdict: "completed",
      expectedResult: "part1.txt exists",
      evidence: "part1.txt written",
      repoRoot: worktree,
    }),
  )
  assert.equal(val1.ok, true, val1.message)
  assert.equal(val1.approved, true)

  const pre1 = await runInCheckout(worktree, () =>
    runPreCommitHook(store, engine, worktree, { RATTORNEY_SESSION_ID: SESSION }),
  )
  assert.equal(pre1.exitCode, 0, pre1.stderr)
  git(worktree, ["commit", "-m", "deliver part 1", "--", "part1.txt"])
  const post1 = await runInCheckout(worktree, () => runPostCommitHook(store, engine, worktree))
  assert.equal(post1.exitCode, 0, post1.stderr)
  assert.equal(post1.conclusion?.requestId, r1)

  // r1 is accepted; r2 stays open; the message remains open in state "working".
  const openAfterR1 = await runInCheckout(worktree, () => engine.currentRecord(SESSION))
  assert.equal(openAfterR1?.state, "working")
  assert.equal(openAfterR1?.requests.find((r) => r.id === r1)?.decision?.kind, "accepted")
  assert.equal(openAfterR1?.requests.find((r) => r.id === r2)?.state, "open")

  // Mutating tool calls (edit, write, bash) for r2 stay allowed in the worktree (offline) AND after
  // moving back to primary (even after worktree removal) AND once the board returns online.
  const mutatingCalls = [
    { tool: "edit", path: join(worktree, "part2.txt") },
    { tool: "write", path: join(worktree, "part2.txt") },
    { tool: "bash", command: "cp part1.txt part2.txt" },
  ]
  for (const call of mutatingCalls) {
    const actions = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: SESSION,
      cwd: worktree,
      ...call,
    })
    assert.equal(
      actions.some((a) => a.kind === "refuse"),
      false,
      `${call.tool} must stay allowed in worktree while r2 is open`,
    )
  }

  // Simulate landing r1 with worktree removal: primary checkout still sees the shared outbox record.
  git(primary, ["worktree", "remove", "--force", worktree])
  const back = await startBoard(board, port)
  t.after(() => back.close())
  clock.value += 60_000
  const primaryActions = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: SESSION,
    cwd: primary,
    tool: "edit",
    path: join(primary, "part2.txt"),
  })
  assert.equal(
    primaryActions.some((a) => a.kind === "refuse"),
    false,
    "mutating write in primary checkout stays allowed after r1 commits while r2 is open",
  )

  // Even after r2 is validated (judgement-needed -> message state "validated"), writes and open lookup stay active.
  const val2 = await runInCheckout(primary, () =>
    engine.recordValidation({
      session: SESSION,
      requestId: r2,
      verdict: "judgement-needed",
      expectedResult: "part2.txt exists",
      evidence: "partial progress",
    }),
  )
  assert.equal(val2.ok, true)
  assert.equal(val2.record?.state, "validated")
  assert.equal((await runInCheckout(primary, () => engine.currentRecord(SESSION)))?.state, "validated")
  const afterVal2 = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: SESSION,
    cwd: primary,
    tool: "edit",
    path: join(primary, "part2.txt"),
  })
  assert.equal(afterVal2.some((a) => a.kind === "refuse"), false)
})

test("validateAndApproveRequest without explicit requestId binds approval to the newly validated r2, not already-validated r1", async (t) => {
  const repo = scratchRepo(t)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: SESSION, prompt: "do r1 and r2", repo })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [
      { "requested-action": "create a.txt", "expected-result": "a.txt exists" },
      { "requested-action": "create b.txt", "expected-result": "b.txt exists" },
    ],
  })
  const [r1, r2] = reading.raisedIds ?? []
  assert.ok(r1 && r2)

  // Validate and commit r1 first.
  writeFileSync(join(repo, "a.txt"), "a\n", "utf8")
  git(repo, ["add", "a.txt"])
  const val1 = await validateAndApproveRequest(engine, store, {
    session: SESSION,
    verdict: "completed",
    expectedResult: "a.txt exists",
    evidence: "a.txt created",
    repoRoot: repo,
    paths: ["a.txt"],
  })
  assert.equal(val1.ok, true)
  assert.equal(val1.requestId, r1)
  assert.equal(val1.approved, true)
  assert.equal((await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })).exitCode, 0)
  git(repo, ["commit", "-m", "add a", "--", "a.txt"])
  assert.equal((await runPostCommitHook(store, engine, repo)).conclusion?.requestId, r1)

  // Now validate r2 WITHOUT passing requestId: approval and commit conclusion must target r2, not r1.
  writeFileSync(join(repo, "b.txt"), "b\n", "utf8")
  git(repo, ["add", "b.txt"])
  const val2 = await validateAndApproveRequest(engine, store, {
    session: SESSION,
    verdict: "completed",
    expectedResult: "b.txt exists",
    evidence: "b.txt created",
    repoRoot: repo,
    paths: ["b.txt"],
  })
  assert.equal(val2.ok, true, val2.message)
  assert.equal(val2.requestId, r2)
  assert.equal(val2.approved, true)
  assert.match(val2.approvalNote ?? "", new RegExp(r2))

  assert.equal((await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })).exitCode, 0)
  git(repo, ["commit", "-m", "add b", "--", "b.txt"])
  const post2 = await runPostCommitHook(store, engine, repo)
  assert.equal(post2.exitCode, 0, post2.stderr)
  assert.equal(post2.conclusion?.requestId, r2)

  // Both r1 and r2 are now concluded as accepted.
  const [finalRecord] = await store.listMessagesBySession(SESSION)
  assert.equal(finalRecord?.state, "accepted")
  assert.equal(finalRecord?.requests.find((r) => r.id === r2)?.decision?.kind, "accepted")
})
