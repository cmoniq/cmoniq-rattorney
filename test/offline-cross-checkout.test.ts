/**
 * The approval of a commit in one checkout, bound in another.
 *
 * The approval of a session lives in the slot of the checkout that validated it. A commit
 * in another checkout of the same repository finds nothing in its own slot - the tests
 * prove that the way out exists and that the refusal names it.
 */

import test from "node:test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { BOARD_DOWN_PROCEDURE } from "../src/hooks/git.js"
import {
  MemoryStore,
  RequestContractEngine,
  bindValidatedApproval,
  formatRecoveryAdvice,
  formatStoreUnavailableRefusal,
  gitBuildApprovedTree,
  gitDir,
  runInCheckout,
  runPreCommitHook,
} from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import {
  SESSION,
  addWorktree,
  git,
  makeUnpinnedStore,
  scratchDir,
  scratchRepo,
  startBoard,
} from "./offline-fixtures.js"
import { captureStreams } from "./cli-capture.js"

/** Run the CLI and keep what it printed, so the note about the binding can be read. */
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
  const store = makeUnpinnedStore(server.url, cacheDir, clock)
  // The board goes down before the work starts.
  await server.close()

  // The request is recorded in the worktree - the session works there.
  const engine = new RequestContractEngine(store)
  await runInCheckout(worktree, () =>
    engine.recordPrompt({ session: SESSION, prompt: "add cross.txt", repo: worktree }),
  )
  const reading = await runInCheckout(worktree, () =>
    engine.recordReading({
      session: SESSION,
      requests: [{ "requested-action": "add cross.txt", "expected-result": "cross.txt exists" }],
    }),
  )
  const requestId = reading.raisedIds![0]!

  // The file is written in the checkout that will commit.
  writeFileSync(join(primary, "cross.txt"), "cross\n", "utf8")
  git(primary, ["add", "cross.txt"])

  // The validation runs in the worktree and names the other checkout as the repository
  // whose tree the approval covers.
  const { code, out } = await runInCheckout(worktree, () =>
    runCliCapturingOutput(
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
    ),
  )
  assert.equal(code, 0, out)
  assert.match(out, /Commit approval bound for validated request/, out)

  // The approval landed in the slot of the checkout that commits, not in the worktree.
  const approval = await store.getApprovalToken(gitDir(primary), false)
  assert.equal(approval?.requestId, requestId)
  assert.deepEqual(approval?.paths, ["cross.txt"])
  await assert.rejects(() => store.getApprovalToken(gitDir(worktree), false))

  // The gate of that checkout accepts the commit of exactly that tree.
  const pre = await runInCheckout(primary, () =>
    runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION }),
  )
  assert.equal(pre.exitCode, 0, pre.stderr)

  // The request record lives in the workstation-shared outbox so both checkouts see it,
  // while the approval token remains bound to the committing checkout slot.
  const inWorktree = await runInCheckout(worktree, () => store.listMessagesBySession(SESSION))
  const inPrimary = await runInCheckout(primary, () => store.listMessagesBySession(SESSION))
  assert.equal(inWorktree.length, 1)
  assert.equal(inPrimary.length, 1)
  assert.equal(inPrimary[0]?.id, inWorktree[0]?.id)
})

test("the offline refusal names the worktree that holds the approval and the command that binds it", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-recover")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  // The session validates its request in its own worktree: the approval lands there.
  const engine = new RequestContractEngine(store)
  await runInCheckout(worktree, () =>
    engine.recordPrompt({ session: SESSION, prompt: "add recover.txt", repo: worktree }),
  )
  const reading = await runInCheckout(worktree, () =>
    engine.recordReading({
      session: SESSION,
      requests: [{ "requested-action": "add recover.txt", "expected-result": "recover.txt exists" }],
    }),
  )
  const requestId = reading.raisedIds![0]!
  writeFileSync(join(worktree, "recover.txt"), "recover\n", "utf8")
  git(worktree, ["add", "recover.txt"])
  const validatedTree = gitBuildApprovedTree(worktree, ["recover.txt"])
  await runInCheckout(worktree, () =>
    engine.recordValidation({
      session: SESSION,
      requestId,
      verdict: "completed",
      expectedResult: "recover.txt exists",
      evidence: "the file is written and staged",
    }),
  )
  const bound = await runInCheckout(worktree, () =>
    bindValidatedApproval(store, worktree, {
      requestId,
      sessionId: SESSION,
      paths: ["recover.txt"],
      validatedTree,
    }),
  )
  assert.equal(bound.approved, true, bound.reason)

  // The commit in the other checkout finds no approval: the gate refuses and leads the way out.
  writeFileSync(join(primary, "recover.txt"), "recover\n", "utf8")
  git(primary, ["add", "recover.txt"])
  const pre = await runInCheckout(primary, () =>
    runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION }),
  )
  assert.equal(pre.exitCode, 1)
  const refusal = pre.stderr ?? ""
  assert.match(refusal, /REFUSED by request-contract-attorney \(pre-commit, fail-closed\)/)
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

test("without an approval elsewhere the refusal says where the request has to be recorded", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  writeFileSync(join(primary, "lonely.txt"), "lonely\n", "utf8")
  git(primary, ["add", "lonely.txt"])
  const engine = new RequestContractEngine(store)
  const pre = await runInCheckout(primary, () =>
    runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION }),
  )
  assert.equal(pre.exitCode, 1)
  const refusal = pre.stderr ?? ""
  assert.match(refusal, /The way out — no approval of another checkout of this repository can be bound/)
  assert.match(refusal, /Looked in the approval slot of every other checkout of this repository/)
  assert.match(refusal, /record the request and validate it in a checkout whose records this one can read/)
  assert.match(refusal, /Bypassing the commit gate is Simon's decision/)
  assert.ok(refusal.includes(BOARD_DOWN_PROCEDURE))
  assert.doesNotMatch(refusal, /--no-verify/, "the refusal never offers a bypass")
})

test("the refusal of a commit without any approval names the approval of another checkout", async (t) => {
  // The board answers here: the approval of the worktree is on the board, under the slot of
  // the worktree. The commit of the primary finds nothing in its own slot - and the refusal
  // leads to the way out, the way it does while the board is down.
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-online")
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await runInCheckout(worktree, () =>
    engine.recordPrompt({ session: SESSION, prompt: "add online.txt", repo: worktree }),
  )
  const reading = await runInCheckout(worktree, () =>
    engine.recordReading({
      session: SESSION,
      requests: [{ "requested-action": "add online.txt", "expected-result": "online.txt exists" }],
    }),
  )
  const requestId = reading.raisedIds![0]!
  writeFileSync(join(worktree, "online.txt"), "online\n", "utf8")
  git(worktree, ["add", "online.txt"])
  const validatedTree = gitBuildApprovedTree(worktree, ["online.txt"])
  await runInCheckout(worktree, () =>
    engine.recordValidation({
      session: SESSION,
      requestId,
      verdict: "completed",
      expectedResult: "online.txt exists",
      evidence: "the file is written and staged",
    }),
  )
  const bound = await runInCheckout(worktree, () =>
    bindValidatedApproval(store, worktree, {
      requestId,
      sessionId: SESSION,
      paths: ["online.txt"],
      validatedTree,
    }),
  )
  assert.equal(bound.approved, true, bound.reason)

  writeFileSync(join(primary, "online.txt"), "online\n", "utf8")
  git(primary, ["add", "online.txt"])
  const pre = await runInCheckout(primary, () =>
    runPreCommitHook(store, engine, primary, { RATTORNEY_SESSION_ID: SESSION }),
  )
  assert.equal(pre.exitCode, 1)
  const refusal = pre.stderr ?? ""
  assert.match(refusal, /There is no approval for this commit/)
  assert.match(refusal, /The way out — the approval of this commit is in another checkout of this repository\./)
  assert.ok(refusal.includes(worktree), "the refusal names the worktree that holds the approval")
  assert.ok(refusal.includes(requestId), "the refusal names the request")
  assert.ok(
    refusal.includes(
      `rattorney request validation --session ${SESSION} --request ${requestId} --verdict completed --repo ${primary} --paths online.txt`,
    ),
    `the refusal names the command that binds the approval: ${refusal}`,
  )
  assert.doesNotMatch(refusal, /--no-verify/, "the refusal never offers a bypass")
})

test("no refusal of the commit gate names a bypass the agent may take", () => {
  const texts = [
    formatStoreUnavailableRefusal("pre-commit", new Error("the board is unreachable")),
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
  const store = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  // The message arrived in the primary checkout; the session then works in its worktree.
  const engine = new RequestContractEngine(store)
  await runInCheckout(primary, () =>
    engine.recordPrompt({ session: SESSION, prompt: "add cwd.txt", repo: primary }),
  )
  const reading = await runInCheckout(primary, () =>
    engine.recordReading({
      session: SESSION,
      requests: [{ "requested-action": "add cwd.txt", "expected-result": "cwd.txt exists" }],
    }),
  )
  const requestId = reading.raisedIds![0]!
  writeFileSync(join(worktree, "cwd.txt"), "cwd\n", "utf8")
  git(worktree, ["add", "cwd.txt"])

  const before = process.cwd()
  process.chdir(worktree)
  t.after(() => process.chdir(before))
  const { code, out } = await runInCheckout(worktree, () =>
    runCliCapturingOutput(
      ["request", "validation", "--session", SESSION, "--request", requestId, "--verdict", "completed",
        "--expected-result", "cwd.txt exists", "--evidence", "staged in the worktree", "--paths", "cwd.txt"],
      store,
    ),
  )
  assert.equal(code, 0, out)

  // The approval is in the slot of the worktree the command ran in, not of the primary checkout.
  const approval = await store.getApprovalToken(gitDir(worktree), false)
  assert.equal(approval?.requestId, requestId)
  await assert.rejects(() => store.getApprovalToken(gitDir(primary), false))
})
