/**
 * The approval of a commit in one checkout, bound in another.
 *
 * Approval tokens are keyed by each checkout's git directory (`gitDir(cwd)`). A commit in
 * another checkout of the same repository finds nothing in its own slot — the tests prove
 * that the way out exists and that the refusal names it, even while the board is down.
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
  runPreCommitHook,
} from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import {
  SESSION,
  addWorktree,
  git,
  makeSplitClient,
  scratchDir,
  scratchRepo,
  startBoard,
} from "./offline-fixtures.js"
import { captureStreams } from "./cli-capture.js"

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
