import { git, initScratchRepo } from "./cli-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bindValidatedApproval, CouchDBStore, gitBuildApprovedTree, gitCommitApprove, gitIsCommitApproved, gitIsTreeApproved, gitRecordApprovedCommit, MemoryEngine, MemoryStore, type MessageRecord, RequestContractEngine, runCli, runPostCommitHook, runPreCommitHook, runPreMergeCommitHook, runPrePushHook, STATE_ACCEPTED, type Store, StoreUnavailableError, WorkEngine } from "../src/index.js"
import { gitCommitShow } from "../src/hooks/git.js"
import { fileURLToPath } from "node:url"
import { RATTORNEY_LEVELS } from "../src/cli/level-tree.js"
import type { LevelNode } from "../src/cli/levels.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

// --- cli.test.ts ---
{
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

  // 4b. pre-push handles an unfetched remoteSha absent from the local object store without crashing.
  git(repo, ["update-ref", "refs/remotes/origin/main", firstSha])
  const missingRemoteSha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  const pushMissingRemoteOk = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${headSha} refs/heads/main ${missingRemoteSha}\n`,
    agentEnv,
  )
  assert.equal(pushMissingRemoteOk.exitCode, 0)

  const pushMissingRemoteRefused = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${badSha} refs/heads/main ${missingRemoteSha}\n`,
    agentEnv,
  )
  assert.equal(pushMissingRemoteRefused.exitCode, 1)
  assert.match(pushMissingRemoteRefused.stderr ?? "", /NOT approved/)
  git(repo, ["update-ref", "-d", "refs/remotes/origin/main"])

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
  assert.equal(pushOk.stderr, undefined)
  assert.match(pushOk.note ?? "", /approved by content/)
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
  assert.equal(pushRes.stderr, undefined)
  assert.match(pushRes.note ?? "", /the push publishes 1 commit\(s\)/)
  assert.match(pushRes.note ?? "", new RegExp(mainHead.slice(0, 8)))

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
}

// --- cli-levels.test.ts ---
{
/**
 * The levels of the command line of rattorney.
 *
 * A level is a word of the path of the command line: the tool itself, a command, a
 * subcommand. Every level prints its own usage when it is asked for it, and a word it does
 * not know is refused by its name.
 *
 * The levels are walked in the tree of the tool, so that a level that the tool grows is
 * covered by this suite without a word here.
 */

/** One level of the tree, with the words that lead to it. */
interface Level {
  /** The words that lead to the level. */
  readonly path: readonly string[]
  /** The level itself. */
  readonly node: LevelNode
}

/** Every level of the tree, with the words that lead to it. */
function levelsOf(node: LevelNode, path: readonly string[] = []): Level[] {
  return [
    { path, node },
    ...node.children.flatMap((child) => levelsOf(child, [...path, child.name])),
  ]
}

/** The command line of the tool that reaches a level. */
function commandLine(level: Level): string {
  return ["rattorney", ...level.path].join(" ")
}

test("TST-HRN-093: every level of the command line prints its own usage and does nothing else", async () => {
  const levels = levelsOf(RATTORNEY_LEVELS)
  assert.ok(levels.length > 50, "the tree of the tool holds its levels")

  for (const level of levels) {
    for (const option of ["--help", "-h"]) {
      const answer = await runCliCapture([...level.path, option], new MemoryStore())

      assert.equal(answer.code, 0, `\`${commandLine(level)} ${option}\` fails`)
      assert.equal(answer.err, "", `\`${commandLine(level)} ${option}\` writes a note`)
      assert.ok(
        answer.out.includes(commandLine(level)),
        `\`${commandLine(level)} ${option}\` does not print the usage of its level`,
      )
    }
  }
})

test("TST-HRN-094: a command the level does not know is refused by its name", async () => {
  const store = new MemoryStore()
  const unknownCommand = await runCliCapture(["bogus"], store)

  assert.equal(unknownCommand.code, 2)
  assert.equal(unknownCommand.out, "")
  assert.ok(unknownCommand.err.includes("unknown command: bogus"))
  assert.ok(unknownCommand.err.includes("at the level: rattorney"))
  assert.ok(unknownCommand.err.includes("commands of this level:"))
  for (const command of ["request", "task", "commit", "help"]) {
    assert.ok(unknownCommand.err.includes(command), `the refusal does not name ${command}`)
  }
})

test("TST-HRN-094: a subcommand the level does not know is refused by its name", async () => {
  const store = new MemoryStore()
  const unknownSubcommand = await runCliCapture(["task", "bogus"], store)

  assert.equal(unknownSubcommand.code, 2)
  assert.equal(unknownSubcommand.out, "")
  assert.ok(unknownSubcommand.err.includes("unknown command: bogus"))
  assert.ok(unknownSubcommand.err.includes("at the level: rattorney task"))
  assert.ok(unknownSubcommand.err.includes("commands of this level:"))
  for (const command of ["create", "list", "show", "export"]) {
    assert.ok(unknownSubcommand.err.includes(command), `the refusal does not name ${command}`)
  }
})

test("TST-HRN-094: a flag the level does not know is refused by its name", async () => {
  const store = new MemoryStore()
  const unknownFlag = await runCliCapture(["task", "list", "--bogus"], store)

  assert.equal(unknownFlag.code, 2)
  assert.equal(unknownFlag.out, "")
  assert.ok(unknownFlag.err.includes("unknown flag: --bogus"))
  assert.ok(unknownFlag.err.includes("at the level: rattorney task list"))
  assert.ok(unknownFlag.err.includes("flags of this level:"))
  assert.ok(unknownFlag.err.includes("--project"))

  const unknownRootFlag = await runCliCapture(["--bogus"], store)

  assert.equal(unknownRootFlag.code, 2)
  assert.ok(unknownRootFlag.err.includes("unknown flag: --bogus"))
  assert.ok(unknownRootFlag.err.includes("at the level: rattorney"))
  assert.ok(unknownRootFlag.err.includes("flags of this level:"))
})

test("TST-HRN-094: the pilot of reqflect refuses the words it does not know too", async () => {
  const store = new MemoryStore()
  const unknownCommand = await runCliCapture(["reqflect", "bogus"], store)

  assert.equal(unknownCommand.code, 2)
  assert.ok(unknownCommand.err.includes("unknown command: bogus"))
  assert.ok(unknownCommand.err.includes("at the level: rattorney reqflect"))
})

test("rattorney request reading --help prints concrete four-ears JSON and chat examples", async () => {
  const answer = await runCliCapture(["request", "reading", "--help"], new MemoryStore())
  assert.equal(answer.code, 0)
  assert.equal(answer.err, "")
  assert.match(answer.out, /Examples:/)
  assert.match(answer.out, /--json '/)
  assert.match(answer.out, /"self-disclosure"/)
  assert.match(answer.out, /"requested-action"/)
  assert.match(answer.out, /"expected-result"/)
  assert.match(answer.out, /"higher-goal"/)
  assert.match(answer.out, /--chat "no task - read-only"/)
})

test("rattorney --version, -v, and help report the version from package.json", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  const store = new MemoryStore()

  for (const flag of ["--version", "-v"]) {
    const answer = await runCliCapture([flag], store)
    assert.equal(answer.code, 0)
    assert.equal(answer.err, "")
    assert.equal(answer.out.trim(), pkg.version)
  }

  const help = await runCliCapture(["help"], store)
  assert.equal(help.code, 0)
  assert.equal(help.err, "")
  assert.ok(help.out.startsWith(`rattorney ${pkg.version} `))
})

test("rattorney CLI runs when invoked through a renamed symlink", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), "rattorney-symlink-"))
  const link = join(dir, "custom-rat-alias")
  try {
    symlinkSync(cli, link)
    const result = spawnSync(process.execPath, [link, "--version"], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), pkg.version)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("JSON-by-default CLI commands accept --json (including before positional ids) and positional request thread <id> works", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const mem = new MemoryEngine(store)
  const reqEngine = new RequestContractEngine(store, work)

  const created = await work.createTask({ project: "rattorney", title: "Json switch test" })
  assert.ok(created.ok && created.value)
  const taskId = created.value.id
  const inc = await work.createIncident({ project: "rattorney", title: "Json incident", severity: "low" })
  assert.ok(inc.ok && inc.value)
  const incId = inc.value.id
  const memory = await mem.add({ title: "Json memory", body: "Hello memory", kind: "decision" })

  await reqEngine.recordPrompt({ session: "ses-json", prompt: "Inspect flags" })
  const reading = await reqEngine.recordReading({
    session: "ses-json",
    requests: [{ "requested-action": "check flags", "expected-result": "flags accepted" }],
  })
  const reqId = reading.raisedIds?.[0]
  assert.ok(reqId)

  for (const argv of [
    ["task", "list", "--json"],
    ["task", "list", "--as-json"],
    ["task", "ready", "--json"],
    ["task", "show", "--json", taskId],
    ["task", "show", taskId, "--json"],
    ["task", "history", "--json", taskId],
    ["task", "create", "--project", "rattorney", "--title", "Created with json", "--json"],
    ["request", "status", "--session", "ses-json", "--json"],
    ["request", "session", "--session", "ses-json", "--json"],
    ["request", "open", "--session", "ses-json", "--json"],
    ["request", "thread", reqId],
    ["request", "thread", "--json", reqId],
    ["request", "thread", reqId, "--json"],
    ["incident", "list", "--json"],
    ["incident", "show", "--json", incId],
    ["memory", "list", "--json"],
    ["memory", "show", "--json", memory.id],
    ["memory", "search", "--json", "Hello"],
  ]) {
    const res = await runCliCapture(argv, store)
    assert.equal(res.code, 0, `${argv.join(" ")} failed: ${res.err}`)
    assert.doesNotThrow(() => parseMarkedJson(res.out), `${argv.join(" ")} should emit valid JSON, got: ${res.out}`)
  }

  // Value-taking --json '<payload>' on request reading still works without treating payload as stray.
  await reqEngine.recordPrompt({ session: "ses-val", prompt: "Second prompt" })
  const readRes = await runCliCapture(
    ["request", "reading", "--session", "ses-val", "--json", JSON.stringify({ chat: "no task - read-only", facts: "ok" })],
    store,
  )
  assert.equal(readRes.code, 0, readRes.err)

  // Stray arguments after boolean --json are still caught.
  const strayRes = await runCliCapture(["task", "list", "--json", "unexpected-arg"], store)
  assert.equal(strayRes.code, 2)
  assert.match(strayRes.err, /unexpected-arg/)
})

test("unknown commands and flags emit targeted nearest-match hints for common CLI guesses", async () => {
  const store = new MemoryStore()

  const reqList = await runCliCapture(["request", "list"], store)
  assert.equal(reqList.code, 2)
  assert.match(reqList.err, /request open/)
  assert.match(reqList.err, /request session/)

  const reqValidate = await runCliCapture(["request", "validate"], store)
  assert.equal(reqValidate.code, 2)
  assert.match(reqValidate.err, /request validation/)

  const rootFocus = await runCliCapture(["focus"], store)
  assert.equal(rootFocus.code, 2)
  assert.match(rootFocus.err, /focus_work/)

  const reqFocus = await runCliCapture(["request", "focus"], store)
  assert.equal(reqFocus.code, 2)
  assert.match(reqFocus.err, /focus_work/)

  const badFlag = await runCliCapture(["commit", "check-ledger", "--commit", "HEAD"], store)
  assert.equal(badFlag.code, 2)
  assert.match(badFlag.err, /--sha/)
})
}
