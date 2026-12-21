import { git, initScratchRepo } from "./cli-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CouchDBStore,
  MemoryStore,
  RequestContractEngine,
  STATE_ACCEPTED,
  StoreUnavailableError,
  bindValidatedApproval,
  gitBuildApprovedTree,
  gitCommitApprove,
  gitIsCommitApproved,
  gitIsTreeApproved,
  gitRecordApprovedCommit,
  runCli,
  runPostCommitHook,
  runPreCommitHook,
  runPreMergeCommitHook,
  runPrePushHook,
  type MessageRecord,
  type Store,
} from "../src/index.js"
import { gitCommitShow } from "../src/hooks/git.js"

test("git hooks enforce fail-closed approval, scope conflict, post-commit ledger + request conclusion, and pre-push", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  // The gate fails closed for an agent; without a session id it would read the commit as
  // the owner's and step aside, so the test names the agent session it plays.
  const agentEnv = { RATTORNEY_SESSION_ID: "ses_1" }

  // Prepare an active validated request in ses_1 and an open request in ses_other claiming conflict.txt.
  await engine.recordPrompt({ session: "ses_1", prompt: "Add feature.txt", repo })
  const r1 = await engine.recordReading({
    session: "ses_1",
    requests: [{ "requested-action": "add feature.txt", "expected-result": "feature.txt exists" }],
  })
  const reqId = r1.raisedIds![0]
  await engine.recordWrittenPaths("ses_1", ["feature.txt"])
  await engine.recordValidation({
    session: "ses_1",
    requestId: reqId,
    verdict: "completed",
    expectedResult: "feature.txt exists",
    evidence: "file written",
  })

  await engine.recordPrompt({ session: "ses_other", prompt: "Work on conflict.txt", repo })
  await engine.recordReading({
    session: "ses_other",
    requests: [{ "requested-action": "edit conflict.txt", "expected-result": "conflict.txt updated" }],
  })
  await engine.recordWrittenPaths("ses_other", ["conflict.txt"])

  // 1. Unapproved commit is refused.
  writeFileSync(join(repo, "feature.txt"), "hello\n", "utf8")
  git(repo, ["add", "feature.txt"])
  const unapproved = await runPreCommitHook(store, engine, repo, agentEnv)
  assert.equal(unapproved.exitCode, 1)
  assert.match(unapproved.stderr ?? "", /no approval/i)

  // 2. Approved commit with another session's open path is refused by scope gate.
  writeFileSync(join(repo, "conflict.txt"), "stolen\n", "utf8")
  git(repo, ["add", "conflict.txt"])
  await gitCommitApprove(store, repo, ["feature.txt", "conflict.txt"], { requestId: reqId, sessionId: "ses_1" })
  const scopeRefused = await runPreCommitHook(store, engine, repo, agentEnv)
  assert.equal(scopeRefused.exitCode, 1)
  assert.match(scopeRefused.stderr ?? "", /conflict\.txt/)

  // 3. Approving only feature.txt passes pre-commit, records ledger in post-commit, and concludes request.
  git(repo, ["reset", "HEAD", "conflict.txt"])
  await gitCommitApprove(store, repo, ["feature.txt"], { requestId: reqId, sessionId: "ses_1" })
  const preOk = await runPreCommitHook(store, engine, repo, agentEnv)
  assert.equal(preOk.exitCode, 0)
  git(repo, ["commit", "-m", "add feature", "--", "feature.txt"])
  const postOk = await runPostCommitHook(store, engine, repo)
  assert.equal(postOk.exitCode, 0)
  assert.equal(postOk.conclusion?.requestId, reqId)

  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  assert.equal(await gitIsCommitApproved(store, repo, headSha), true)
  const sessions = await engine.viewSession("ses_1")
  assert.equal(sessions[0].state, STATE_ACCEPTED)
  assert.equal(sessions[0].requests[0].decision?.commit, headSha)

  // 4. pre-push accepts approved commit and refuses an unapproved commit.
  const firstSha = git(repo, ["rev-parse", "HEAD~1"]).trim()
  const pushOk = await runPrePushHook(store, repo, `refs/heads/main ${headSha} refs/heads/main ${firstSha}\n`, agentEnv)
  assert.equal(pushOk.exitCode, 0)

  writeFileSync(join(repo, "unapproved.txt"), "sneaky\n", "utf8")
  git(repo, ["add", "unapproved.txt"])
  git(repo, ["commit", "-m", "unapproved commit"])
  const badSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const pushRefused = await runPrePushHook(store, repo, `refs/heads/main ${badSha} refs/heads/main ${firstSha}\n`, agentEnv)
  assert.equal(pushRefused.exitCode, 1)
  assert.match(pushRefused.stderr ?? "", /NOT approved/)

  // 5. pre-merge-commit refuses unapproved merge.
  const mergeRefused = await runPreMergeCommitHook(store, engine, repo, agentEnv)
  assert.equal(mergeRefused.exitCode, 1)
})

test("the validated request binds the approval, the owner's commit needs no token, and the ledger holds the content", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // A validated request is the approval - nobody confirms it in between.
  await engine.recordPrompt({ session: "ses_agent", prompt: "Add agent.txt", repo })
  const r1 = await engine.recordReading({
    session: "ses_agent",
    requests: [{ "requested-action": "add agent.txt", "expected-result": "agent.txt exists" }],
  })
  const reqId = r1.raisedIds![0]
  await engine.recordWrittenPaths("ses_agent", ["agent.txt"])
  writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  const validatedTree = gitBuildApprovedTree(repo, ["agent.txt"])
  await engine.recordValidation({
    session: "ses_agent",
    requestId: reqId,
    verdict: "completed",
    expectedResult: "agent.txt exists",
    evidence: "the file holds the content",
  })
  const bound = await bindValidatedApproval(store, repo, {
    requestId: reqId,
    sessionId: "ses_agent",
    paths: ["agent.txt"],
    validatedTree,
  })
  assert.equal(bound.approved, true, bound.reason)

  // A commit that carries a path the validation does not cover is refused and names the path.
  writeFileSync(join(repo, "extra.txt"), "not validated\n", "utf8")
  git(repo, ["add", "extra.txt"])
  const extraRefused = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: "ses_agent" })
  assert.equal(extraRefused.exitCode, 1)
  assert.match(extraRefused.stderr ?? "", /extra\.txt/)
  git(repo, ["reset", "HEAD", "extra.txt"])
  rmSync(join(repo, "extra.txt"))

  // The commit of exactly the validated tree passes and lands in the ledger.
  const preOk = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: "ses_agent" })
  assert.equal(preOk.exitCode, 0, preOk.stderr)
  git(repo, ["commit", "-m", "add agent.txt", "--", "agent.txt"])
  assert.equal((await runPostCommitHook(store, engine, repo)).exitCode, 0)
  const agentSha = git(repo, ["rev-parse", "HEAD"]).trim()
  assert.equal(await gitIsCommitApproved(store, repo, agentSha), true)

  // The owner's own commit needs no token - the owner reviews his own work.
  const ownerRepo = initScratchRepo()
  t.after(() => rmSync(ownerRepo, { recursive: true, force: true }))
  writeFileSync(join(ownerRepo, "owner.txt"), "by the owner\n", "utf8")
  git(ownerRepo, ["add", "owner.txt"])
  const ownerPre = await runPreCommitHook(store, engine, ownerRepo, {})
  assert.equal(ownerPre.exitCode, 0, ownerPre.stderr)
  git(ownerRepo, ["commit", "-m", "owner commit"])
  assert.equal((await runPostCommitHook(store, engine, ownerRepo)).exitCode, 0)
  const ownerSha = git(ownerRepo, ["rev-parse", "HEAD"]).trim()
  assert.equal(await gitIsCommitApproved(store, ownerRepo, ownerSha), true)

  // The ledger holds the content: another commit with the same tree passes the push gate.
  git(ownerRepo, ["commit", "--allow-empty", "-m", "same content"])
  const sameContentSha = git(ownerRepo, ["rev-parse", "HEAD"]).trim()
  assert.notEqual(sameContentSha, ownerSha)
  assert.equal(await gitIsTreeApproved(store, ownerRepo, sameContentSha), true)
  // The remote knows the initial commit - the push publishes the two commits above it.
  const initialSha = git(ownerRepo, ["rev-parse", "HEAD~2"]).trim()
  git(ownerRepo, ["update-ref", "refs/remotes/origin/main", initialSha])
  const pushOk = await runPrePushHook(
    store,
    ownerRepo,
    `refs/heads/main ${sameContentSha} refs/heads/main ${initialSha}\n`,
  )
  assert.equal(pushOk.exitCode, 0, pushOk.stderr)
  assert.match(pushOk.stderr ?? "", /approved by content/)
})

test("git hooks handle deletions, renames, missing paths, worktree ledger sharing, and new-branch remote exclusion", async (t) => {
  const repo = initScratchRepo()
  const wtParent = mkdtempSync(join(tmpdir(), "rattorney-wt-"))
  t.after(() => {
    rmSync(wtParent, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // Missing path approval fails naming the offending path.
  await assert.rejects(
    () => gitCommitApprove(store, repo, ["no-such-file.txt"]),
    /the path cannot be approved: no-such-file\.txt/,
  )

  // Deletion and deleted directory approvals succeed.
  mkdirSync(join(repo, "dir"), { recursive: true })
  writeFileSync(join(repo, "dir/one.txt"), "one\n", "utf8")
  git(repo, ["add", "dir"])
  await gitCommitApprove(store, repo, ["dir"])
  assert.equal((await runPreCommitHook(store, engine, repo)).exitCode, 0)
  git(repo, ["commit", "-m", "add dir", "--", "dir"])
  await runPostCommitHook(store, engine, repo)

  unlinkSync(join(repo, "dir/one.txt"))
  rmSync(join(repo, "dir"), { recursive: true, force: true })
  git(repo, ["add", "-A", "--", "dir"])
  await gitCommitApprove(store, repo, ["dir"])
  assert.equal((await runPreCommitHook(store, engine, repo)).exitCode, 0)
  git(repo, ["commit", "-m", "remove dir", "--", "dir"])
  await runPostCommitHook(store, engine, repo)

  // Worktree shares the commit ledger of the main checkout.
  const mainHead = git(repo, ["rev-parse", "HEAD"]).trim()
  const firstSha = git(repo, ["rev-parse", "HEAD~1"]).trim()
  const wtDir = join(wtParent, "agent")
  git(repo, ["worktree", "add", "-q", "-b", "agent/x", wtDir])
  assert.equal(await gitIsCommitApproved(store, wtDir, mainHead), true)

  // New-branch push checks only commits the remote lacks (remote already knows firstSha).
  git(repo, ["update-ref", "refs/remotes/origin/main", firstSha])
  const nullSha = "0000000000000000000000000000000000000000"
  const pushRes = await runPrePushHook(store, wtDir, `refs/heads/agent/x ${mainHead} refs/heads/agent/x ${nullSha}\n`)
  assert.equal(pushRes.exitCode, 0)
  assert.match(pushRes.stderr ?? "", /the push publishes 1 commit\(s\)/)
  assert.match(pushRes.stderr ?? "", new RegExp(mainHead.slice(0, 8)))

  // Manual ledger recording works (used for baseline seeding and agent commits).
  const initialSha = git(repo, ["rev-parse", "HEAD~2"]).trim()
  assert.equal(await gitIsCommitApproved(store, repo, initialSha), false)
  await gitRecordApprovedCommit(store, repo, { sha: initialSha })
  assert.equal(await gitIsCommitApproved(store, repo, initialSha), true)
})

test("D14: approval/push fail closed on unreachable store, scope check fails open with warning", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  writeFileSync(join(repo, "a.txt"), "a\n", "utf8")
  git(repo, ["add", "a.txt"])

  // Completely unreachable CouchDB -> the agent's pre-commit and the pre-push fail CLOSED.
  const deadStore = new CouchDBStore({ url: "http://127.0.0.1:1", timeoutMs: 250 })
  const deadEngine = new RequestContractEngine(deadStore)
  const preClosed = await runPreCommitHook(deadStore, deadEngine, repo, {
    RATTORNEY_SESSION_ID: "ses_agent",
  })
  assert.equal(preClosed.exitCode, 1)
  assert.match(preClosed.stderr ?? "", /fail-closed/)

  // The owner's own commit needs no token - the owner reviews his own work - so it goes
  // through with a warning while the store is down.
  const ownerPre = await runPreCommitHook(deadStore, deadEngine, repo, {})
  assert.equal(ownerPre.exitCode, 0, ownerPre.stderr)
  assert.match(ownerPre.stderr ?? "", /store is unreachable/)

  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const nullSha = "0000000000000000000000000000000000000000"
  const pushClosed = await runPrePushHook(deadStore, repo, `refs/heads/main ${headSha} refs/heads/main ${nullSha}\n`)
  assert.equal(pushClosed.exitCode, 1)
  assert.match(pushClosed.stderr ?? "", /fail-closed/)

  // Approvals store healthy, requests DB query throws StoreUnavailableError -> scope fails OPEN with warning.
  class PartialStore extends MemoryStore {
    override async listAllMessages(): Promise<MessageRecord[]> {
      throw new StoreUnavailableError("requests DB temporarily unreachable")
    }
  }
  const partialStore: Store = new PartialStore()
  const partialEngine = new RequestContractEngine(partialStore)
  await gitCommitApprove(partialStore, repo, ["a.txt"], { sessionId: "ses_1" })
  const preOpenScope = await runPreCommitHook(partialStore, partialEngine, repo)
  assert.equal(preOpenScope.exitCode, 0)
  assert.match(preOpenScope.stderr ?? "", /scope check skipped \(fail-open\)/)
})

test("rattorney CLI drives full request lifecycle and charter commands", async () => {
  const store = new MemoryStore()
  assert.equal(await runCli(["--version"], store), 0)
  assert.equal(await runCli(["charter", "audit"], store), 0)
  assert.equal(await runCli(["request", "prompt", "--session", "ses_cli", "--text", "Explain foo"], store), 0)
  assert.equal(
    await runCli(
      ["request", "reading", "--session", "ses_cli", "--chat", "no task - read-only", "--facts", "User asked about foo"],
      store,
    ),
    0,
  )
  assert.equal(await runCli(["request", "response", "--session", "ses_cli", "--text", "Foo does bar."], store), 0)
  assert.equal(await runCli(["request", "status", "--session", "ses_cli"], store), 0)

  const records = await store.listMessagesBySession("ses_cli")
  assert.equal(records.length, 1)
  assert.equal(records[0].state, "reported")
  assert.equal(records[0].message?.chat, "no task - read-only")
})

test("the commit approval refuses an unknown flag and an approval that names no path", async () => {
  const store = new MemoryStore()
  const repo = initScratchRepo()
  writeFileSync(join(repo, "a.txt"), "a\n", "utf8")
  const tokenKey = join(repo, ".git")

  // The usage of the level is asked for: the command prints it and binds no approval.
  assert.equal(await runCli(["commit", "approve", "--repo", repo, "--help"], store), 0)
  assert.equal(await store.getApprovalToken(tokenKey, false), undefined)

  // An unknown flag is a mistake: the command refuses it and binds no approval.
  assert.equal(await runCli(["commit", "approve", "--repo", repo, "--bogus"], store), 2)
  assert.equal(await store.getApprovalToken(tokenKey, false), undefined)

  // An approval without paths would cover the whole index: it has to be asked for on purpose.
  assert.equal(await runCli(["commit", "approve", "--repo", repo], store), 2)
  assert.equal(await store.getApprovalToken(tokenKey, false), undefined)

  // The paths named are the paths the approval covers.
  assert.equal(await runCli(["commit", "approve", "--repo", repo, "--", "a.txt"], store), 0)
  const approval = await store.getApprovalToken(tokenKey, false)
  assert.deepEqual(approval?.paths, ["a.txt"])
})

test("the approval of a landing names the tree of a commit - it needs no path", async () => {
  const store = new MemoryStore()
  const repo = initScratchRepo()
  const tokenKey = join(repo, ".git")
  writeFileSync(join(repo, "landed.txt"), "landed\n", "utf8")
  git(repo, ["add", "landed.txt"])
  git(repo, ["commit", "-m", "the commit on the branch"])
  const tip = git(repo, ["rev-parse", "HEAD"]).trim()

  // The landing names the tree of the commit: the content comes from the commit, not from an
  // index, so no path and no --all are asked for.
  assert.equal(await runCli(["commit", "approve", "--repo", repo, "--from", tip], store), 0)
  const approval = await store.getApprovalToken(tokenKey, false)
  assert.equal(approval?.tree, git(repo, ["rev-parse", `${tip}^{tree}`]).trim())
  assert.deepEqual(approval?.paths, [])
})

test("a diff that is larger than the buffer of a child process is read whole", () => {
  const repo = initScratchRepo()
  // A commit that removes a corpus carries a diff of tens of megabytes - more than the default
  // buffer of one megabyte that a child process gets by default.
  const big = `${"x".repeat(2 * 1024 * 1024)}\n`
  writeFileSync(join(repo, "big.txt"), big, "utf8")
  git(repo, ["add", "big.txt"])
  git(repo, ["commit", "-m", "a large file"])
  writeFileSync(join(repo, "big.txt"), `${big}${big}`, "utf8")

  const shown = gitCommitShow(repo, ["big.txt"])
  assert.ok(shown.length > big.length, "the diff is cut off")
  assert.ok(shown.includes(big.slice(-64)), "the tail of the diff is missing")
})

test("a command that prints a large payload writes it whole through a pipe", () => {
  const repo = initScratchRepo()
  const big = `${"y".repeat(2 * 1024 * 1024)}\n`
  writeFileSync(join(repo, "big.txt"), big, "utf8")
  git(repo, ["add", "big.txt"])
  git(repo, ["commit", "-m", "a large file"])
  writeFileSync(join(repo, "big.txt"), `${big}${big}`, "utf8")

  // The child writes into a pipe: a forced exit would win the race against the queued write
  // and the reader would get a truncated payload.
  const cli = join(import.meta.dirname, "..", "src", "cli", "main.js")
  const out = execFileSync(process.execPath, [cli, "commit", "show", "--repo", repo, "--", "big.txt"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  assert.ok(out.length > big.length, "the output of the command is cut off")
  assert.ok(out.includes(big.slice(-64)), "the tail of the output is missing")
})
