import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bindValidatedApproval, type CommitLedgerEntry, gitApprovedPaths, gitBuildApprovedTree, gitDir, gitIsCommitApproved, gitRecordApprovedCommit, MemoryStore, RemoteHttpStore, RequestContractEngine, runCli, runPostCommitHook, runPreCommitHook, startRattorneyHttpServer, StoreUnavailableError, validateAndApproveRequest } from "../src/index.js"
import { git, initScratchRepo } from "./cli-helpers.js"
import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"
import { isOwnerCommit } from "../src/hooks/git-context.js"
import { runCliCapture } from "./work-cli-helpers.js"
import { git as __m5_git, scratchRepo } from "./offline-fixtures.js"
import { mutateMessageRecord } from "../src/core/record-mutation.js"
import { extractWrittenPaths } from "../src/core/write-detect.js"
import { gitCommitApprove } from "../src/hooks/git.js"
import { ConflictError, type Store } from "../src/store/types.js"

import { cloneScratchRepo } from "./git-worktree-template.js"

// --- approval-tree.test.ts (WF-RAT-07) ---
{
function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function initScratchRepo(): string {
	return cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-tree-")))
}

test("a scratch file outside the repository does not break the approval tree", (t) => {
	const repo = initScratchRepo()
	const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-scratch-")))
	t.after(() => {
		rmSync(repo, { recursive: true, force: true })
		rmSync(scratchDir, { recursive: true, force: true })
	})
	const scratch = join(scratchDir, "recover_tasks.mjs")
	writeFileSync(scratch, "scratch\n", "utf8")

	writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")

	// The session record names the scratch file; the approval covers the repository path.
	const paths = gitApprovedPaths(repo, ["agent.txt", scratch])
	assert.deepEqual(paths, ["agent.txt"])
	const tree = gitBuildApprovedTree(repo, paths)

	// The tree holds the repository path; the scratch file contributes nothing.
	git(repo, ["add", "-A", "--", "agent.txt"])
	assert.equal(tree, git(repo, ["write-tree"]).trim())
})

test("only the paths inside the repository are approved", (t) => {
	const repo = initScratchRepo()
	t.after(() => rmSync(repo, { recursive: true, force: true }))

	const outside = join(repo, "..", "outside.txt")
	writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")
	assert.deepEqual(gitApprovedPaths(repo, [outside, "../elsewhere/file.txt", "agent.txt"]), ["agent.txt"])
	// An absolute path inside the repository is a repository path.
	assert.deepEqual(gitApprovedPaths(repo, [join(repo, "agent.txt")]), [join(repo, "agent.txt")])
})

test("a path that git refuses carries no content of the commit", (t) => {
	const repo = initScratchRepo()
	t.after(() => rmSync(repo, { recursive: true, force: true }))

	// A path that git does not know and that is not on the disk.
	assert.deepEqual(gitApprovedPaths(repo, ["$TMPIDX", "never-written.txt"]), [])
	// A path that git ignores cannot be staged.
	writeFileSync(join(repo, ".gitignore"), "ignored.txt\n", "utf8")
	writeFileSync(join(repo, "ignored.txt"), "ignored\n", "utf8")
	assert.deepEqual(gitApprovedPaths(repo, ["ignored.txt"]), [])
	// A file that is gone from the working tree still counts - the commit may delete it.
	unlinkSync(join(repo, "README.md"))
	assert.deepEqual(gitApprovedPaths(repo, ["README.md"]), ["README.md"])
})

test("a request that touched only scratch files approves nothing", (t) => {
	const repo = initScratchRepo()
	const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-scratch-")))
	t.after(() => {
		rmSync(repo, { recursive: true, force: true })
		rmSync(scratchDir, { recursive: true, force: true })
	})
	const scratch = join(scratchDir, "notes.mjs")
	writeFileSync(scratch, "scratch\n", "utf8")

	assert.deepEqual(gitApprovedPaths(repo, [scratch]), [])
})

test("D13: shared validateAndApproveRequest binds commit approval for judgement-needed", async (t) => {
	const repo = initScratchRepo()
	t.after(() => rmSync(repo, { recursive: true, force: true }))
	const target = join(repo, "feature.txt")
	writeFileSync(target, "work in progress\n", "utf8")

	const store = new MemoryStore()
	const engine = new RequestContractEngine(store)
	await engine.recordPrompt({ session: "ses_judge", prompt: "Update feature.txt", repo })
	const reading = await engine.recordReading({
		session: "ses_judge",
		requests: [{ "requested-action": "edit feature.txt", "expected-result": "feature.txt updated" }],
	})
	const requestId = reading.raisedIds![0]
	await engine.recordWrittenPaths("ses_judge", ["feature.txt"])

	const res = await validateAndApproveRequest(engine, store, {
		session: "ses_judge",
		requestId,
		verdict: "judgement-needed",
		expectedResult: "feature.txt updated",
		evidence: "wrote feature.txt; awaiting the developer's check",
		repoRoot: repo,
	})

	assert.equal(res.ok, true)
	assert.equal(res.approved, true)
	assert.match(res.approvalNote ?? "", /Commit approval bound/)
	const approval = await store.getApprovalToken(gitDir(repo))
	assert.ok(approval, "judgement-needed must bind a commit approval token")
	assert.equal(approval.requestId, requestId)
	assert.equal(approval.sessionId, "ses_judge")
	assert.deepEqual(approval.paths, ["feature.txt"])
})
}

// --- tree-anywhere.test.ts ---
{
/**
 * The tests of the question the ledger has to answer across repositories:
 * does the ledger hold this tree - this content - anywhere?
 *
 * The question matters for a transfer: content that was approved once has passed the
 * gates, and a repository that takes that content over does not change it.
 */

const SERVICE_TOKEN = "test-tree-token"
const OLD_REPO = "/home/dev/projects/simon_ide/.git"
const NEW_REPO = "/home/dev/projects/my-workspace/.git"
const TREE = "8ccfcc7306e0fd55fcec5bfea2a7ac67afa495da"

/** An entry of the ledger: a commit of a repository that was approved. */
function ledgerEntry(repo: string, sha: string, tree: string): CommitLedgerEntry {
  return {
    id: `commit:${repo}:${sha}`,
    schemaVersion: 1,
    type: "commit-ledger",
    repo,
    sha,
    tree,
    requestId: "2026-12-03T09-54-34-163Z_r1",
    sessionId: "ses_tree_test",
    approvedAt: "2026-12-03T10:47:35.000Z",
  }
}

test("the ledger finds the tree of a commit of another repository", async () => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))

  // The repository-scoped question does not see the tree of the other repository.
  assert.equal(await store.isTreeApproved(OLD_REPO, TREE), true)
  assert.equal(await store.isTreeApproved(NEW_REPO, TREE), false)

  // The question without a repository sees it: the content was approved once.
  assert.equal(await store.isTreeApprovedAnywhere(TREE), true)
})

test("the ledger holds the exact tree, not a tree that looks like it", async () => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))

  // A prefix is not the tree - the content of a subtree is not the content of the tree.
  assert.equal(await store.isTreeApprovedAnywhere(TREE.slice(0, 12)), false)
  assert.equal(await store.isTreeApprovedAnywhere(`${TREE}0`), false)
  assert.equal(await store.isTreeApprovedAnywhere(""), false)
})

test("the service and the remote client carry the question across repositories", async (t) => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))
  const server = await startRattorneyHttpServer({
    store,
    token: SERVICE_TOKEN,
    host: "127.0.0.1",
    port: 0,
  })
  t.after(() => server.close())

  const client = new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN })
  assert.equal(await client.isTreeApprovedAnywhere(TREE), true)
  assert.equal(await client.isTreeApprovedAnywhere("0000000000000000000000000000000000000000"), false)
})

test("the CLI answers the question for the gate that asks it", async () => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))

  // 0 = the ledger holds the tree, 1 = it does not hold it, 2 = it could not be asked.
  assert.equal(await runCli(["commit", "check-tree", "--tree", TREE], store), 0)
  assert.equal(
    await runCli(["commit", "check-tree", "--tree", "0000000000000000000000000000000000000000"], store),
    1,
  )
  assert.equal(await runCli(["commit", "check-tree"], store), 2)
})

test("the CLI refuses the question when the ledger cannot be reached", async () => {
  const store = new MemoryStore()
  const broken = Object.create(store) as MemoryStore
  broken.isTreeApprovedAnywhere = async () => {
    throw new Error("the ledger is unreachable")
  }

  // The answer "not asked" is not the answer "not held": the two have to stay apart.
  assert.equal(await runCli(["commit", "check-tree", "--tree", TREE], broken), 2)
})
}

// --- refused-commit-approval.test.ts ---
{
/**
 * The approval of a commit that the commit-msg hook refused.
 *
 * pre-commit hands the approval to post-commit; when commit-msg refuses the message, git makes no
 * commit and post-commit never runs. The retry with a corrected message keeps the approval as long
 * as the staged tree is the same.
 */

const AGENT = { RATTORNEY_SESSION_ID: "ses_agent" }

/** A scratch repository with agent.txt staged and approved through a validated request. */
async function approvedRepo(): Promise<{ repo: string; store: MemoryStore; engine: RequestContractEngine }> {
  const repo = initScratchRepo()
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses_agent", prompt: "Add agent.txt", repo })
  const reading = await engine.recordReading({
    session: "ses_agent",
    requests: [{ "requested-action": "add agent.txt", "expected-result": "agent.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  await engine.recordWrittenPaths("ses_agent", ["agent.txt"])
  writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  const validatedTree = gitBuildApprovedTree(repo, ["agent.txt"])
  await engine.recordValidation({
    session: "ses_agent",
    requestId,
    verdict: "completed",
    expectedResult: "agent.txt exists",
    evidence: "the file holds the content",
  })
  const bound = await bindValidatedApproval(store, repo, { requestId, sessionId: "ses_agent", paths: ["agent.txt"], validatedTree })
  assert.equal(bound.approved, true, bound.reason)
  return { repo, store, engine }
}

test("the retry of a commit that commit-msg refused keeps the approval of the same staged tree", async (t) => {
  const { repo, store, engine } = await approvedRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  // pre-commit passes, then commit-msg refuses: no commit, no post-commit.
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 0)

  const retry = await runPreCommitHook(store, engine, repo, AGENT)
  assert.equal(retry.exitCode, 0, retry.stderr)
  git(repo, ["commit", "-m", "add agent.txt", "--", "agent.txt"])
  assert.equal((await runPostCommitHook(store, engine, repo)).exitCode, 0)
  assert.equal(await gitIsCommitApproved(store, repo, git(repo, ["rev-parse", "HEAD"]).trim()), true)

  // The commit that went through spends the approval: the next content needs its own.
  writeFileSync(join(repo, "agent.txt"), "changed content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 1)
})

test("the left-over approval of a refused commit does not cover a different staged tree", async (t) => {
  const { repo, store, engine } = await approvedRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 0)

  writeFileSync(join(repo, "agent.txt"), "other content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 1)
})
}

// --- agent-commit-recognition.test.ts ---
{
/**
 * Who commits: the owner at the keyboard or an agent.
 *
 * The environments are the ones the agentic IDEs give to the commands they run by themselves,
 * without a plugin of Cmoniq. A plugin that is missing must not turn an agent into the owner.
 */
const AGENT_ENVIRONMENTS = [
  { name: "Claude Code with its session", env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "ses_claude" }, session: "ses_claude" },
  { name: "Claude Code without a session", env: { CLAUDECODE: "1" }, session: "" },
  { name: "Codex", env: { CODEX_THREAD_ID: "thread_codex" }, session: "thread_codex" },
  { name: "OpenCode", env: { OPENCODE_SESSION_ID: "ses_open" }, session: "ses_open" },
  { name: "the hand-off of ide-adapter", env: { RATTORNEY_SESSION_ID: "ses_named" }, session: "ses_named" },
] as const

for (const { name, env, session } of AGENT_ENVIRONMENTS) {
  test(`an unapproved commit of ${name} is refused`, async (t) => {
    const repo = initScratchRepo()
    t.after(() => rmSync(repo, { recursive: true, force: true }))
    const store = new MemoryStore()
    writeFileSync(join(repo, "agent.txt"), "content\n", "utf8")
    git(repo, ["add", "agent.txt"])

    assert.equal(agentSessionOf(env), session)
    assert.equal(isOwnerCommit(repo, env), false)
    const outcome = await runPreCommitHook(store, new RequestContractEngine(store), repo, env)
    assert.equal(outcome.exitCode, 1, outcome.stderr)
  })
}

test("a commit without a mark of an agent stays the commit of the owner", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()
  writeFileSync(join(repo, "owner.txt"), "content\n", "utf8")
  git(repo, ["add", "owner.txt"])
  assert.equal(isOwnerCommit(repo, {}), true)
  assert.equal((await runPreCommitHook(store, new RequestContractEngine(store), repo, {})).exitCode, 0)
})

test("the session a tool named wins over the one of the IDE", () => {
  assert.equal(agentSessionOf({ RATTORNEY_SESSION_ID: "named", CLAUDE_CODE_SESSION_ID: "ide" }), "named")
})
}

// --- ledger-entry.test.ts ---
{
/** Run a git command in the scratch repository. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A scratch repository with one commit in it. */
function initScratchRepo(): string {
  return cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-ledger-")))
}

test("the ledger entry of a commit names the request and the session it was approved under", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const sha = git(repo, ["rev-parse", "HEAD"]).trim()
  await gitRecordApprovedCommit(store, repo, { sha, requestId: "req-1", sessionId: "ses-1" })

  const result = await runCliCapture(["commit", "ledger-entry", "--sha", sha, "--repo", repo], store)

  assert.equal(result.code, 0)
  assert.match(result.out, /^request req-1$/m)
  assert.match(result.out, /^session ses-1$/m)
})

test("a commit the ledger does not hold is answered with the exit code 1 and no line", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const sha = git(repo, ["rev-parse", "HEAD"]).trim()

  const result = await runCliCapture(["commit", "ledger-entry", "--sha", sha, "--repo", repo], store)

  assert.equal(result.code, 1)
  assert.equal(result.out, "")
  assert.equal(result.err, "")
})
}

// --- post-commit-replay.test.ts ---
{
const git = __m5_git
/**
 * Proves TST-RAT-089 — while the remote server is down, a commit that a rebase replays reports a note,
 * and every other commit without a readable approval still warns.
 */

/** A store whose board is down and whose cache holds no approval. */
class UnreachableStore extends MemoryStore {
  override async getApprovalToken(repo: string): Promise<never> {
    throw new StoreUnavailableError(`The remote server is unreachable and the offline cache holds no pending approval for ${repo}.`)
  }
}

test("a commit that a rebase replays is noted, not warned", async (t) => {
  const repo = scratchRepo(t)
  const store = new UnreachableStore()
  const engine = new RequestContractEngine(store)
  mkdirSync(join(git(repo, ["rev-parse", "--absolute-git-dir"]).trim(), "rebase-merge"))

  const outcome = await runPostCommitHook(store, engine, repo)

  assert.equal(outcome.exitCode, 0)
  assert.equal(outcome.stderr, undefined)
  assert.match(outcome.note ?? "", /rebase replays/)
})

test("an ordinary commit without a readable approval still warns", async (t) => {
  const repo = scratchRepo(t)
  const store = new UnreachableStore()
  const engine = new RequestContractEngine(store)

  const outcome = await runPostCommitHook(store, engine, repo)

  assert.equal(outcome.exitCode, 0)
  assert.equal(outcome.note, undefined)
  assert.match(outcome.stderr ?? "", /WARNING: post-commit could not read pending approval/)
})
}

// --- parallel-writes.test.ts ---
{
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A repository of the test itself, with the hooks of the machine out of the way. */
function initScratchRepo(): string {
  return cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-parallel-")))
}

/** The paths of the record of a session, in the order the record holds them. */
async function pathsOfRecord(store: MemoryStore, session: string): Promise<string[]> {
  const records = await store.listMessagesBySession(session)
  const record = records[records.length - 1]
  return [...(record.paths ?? [])].sort()
}

/**
 * A store that lets two writers read the same revision before either of them writes.
 *
 * The delay after the read gives the second writer the chance to read the record the first
 * writer is about to change - the race the guard has to survive.
 */
function racingStore(inner: MemoryStore): Store {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop !== "getMessage") return typeof value === "function" ? value.bind(target) : value
      return async (id: string) => {
        const doc = await target.getMessage(id)
        await new Promise((resolve) => setImmediate(resolve))
        return doc
      }
    },
  })
}

test("the record of a session holds every path that parallel write calls wrote", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses_parallel", prompt: "write the files" })

  const paths = ["one.ts", "two.ts", "three.ts", "four.ts", "five.ts"]
  await Promise.all(paths.map((path) => engine.recordWrittenPaths("ses_parallel", [path])))

  assert.deepEqual(await pathsOfRecord(store, "ses_parallel"), [...paths].sort())
})

test("a commit of paths that were written in parallel passes the pre-commit gate", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_gate"

  await engine.recordPrompt({ session, prompt: "write the files" })
  const reading = await engine.recordReading({
    session,
    requests: [{ "requested-action": "write the files", "expected-result": "the files exist" }],
  })
  const requestId = reading.raisedIds?.[0]
  assert.ok(requestId)

  const paths = ["one.ts", "two.ts", "three.ts"]
  for (const path of paths) writeFileSync(join(repo, path), `export const ${path} = 1\n`, "utf8")
  await Promise.all(paths.map((path) => engine.recordWrittenPaths(session, [path])))

  // The approval of the request covers the paths the record names - every one of them.
  const recorded = await pathsOfRecord(store, session)
  assert.deepEqual(recorded, [...paths].sort())
  const validated = await engine.recordValidation({
    session,
    requestId,
    verdict: "completed",
    expectedResult: "the files exist",
    evidence: "the files are written",
    validatedPaths: recorded,
  })
  assert.equal(validated.ok, true)

  await gitCommitApprove(store, repo, recorded, { requestId, sessionId: session })
  git(repo, ["add", "--", ...recorded])

  const outcome = await runPreCommitHook(store, engine, repo, {
    ...process.env,
    RATTORNEY_SESSION_ID: session,
  })
  assert.equal(outcome.exitCode, 0, outcome.stderr)
  assert.doesNotMatch(outcome.stderr ?? "", /not approved/)
})

test("the store refuses the writer that read the record first, and the change is merged", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const record = await engine.recordPrompt({ session: "ses_cas", prompt: "write" })

  const first = await store.getMessage(record.id)
  const second = await store.getMessage(record.id)
  assert.ok(first?.rev && second?.rev)

  await store.putMessageIfMatch({ ...first.value, paths: ["one.ts"] }, first.rev)
  // The second writer read the record before the first one wrote: its write is refused.
  await assert.rejects(
    () => store.putMessageIfMatch({ ...second.value, paths: ["two.ts"] }, second.rev),
    (err: unknown) => err instanceof ConflictError,
  )

  // Two writers that read the same revision: the second one merges into the fresh record.
  const racing = racingStore(store)
  const seed = await racing.getMessage(record.id)
  assert.ok(seed)
  await Promise.all([
    mutateMessageRecord(racing, record.id, (fresh) => {
      fresh.paths = [...(fresh.paths ?? []), "three.ts"]
      return true
    }),
    mutateMessageRecord(racing, record.id, (fresh) => {
      fresh.paths = [...(fresh.paths ?? []), "four.ts"]
      return true
    }),
  ])
  const merged = await store.getMessage(record.id)
  assert.deepEqual([...(merged?.value.paths ?? [])].sort(), ["four.ts", "one.ts", "three.ts"])
})

test("the paths of a shell command name the files it touches", () => {
  // A redirection into a variable that the command does not set names no file.
  assert.deepEqual(extractWrittenPaths("bash", { command: 'echo hi > "$EX.tmp"' }), [])
  // A redirection into a variable the command sets names the file the variable holds.
  assert.deepEqual(extractWrittenPaths("bash", { command: 'EX=out.txt; echo hi > "$EX"' }), ["out.txt"])
  // A move touches the file it takes and the file it puts.
  assert.deepEqual(extractWrittenPaths("bash", { command: "mv old.txt new.txt" }), ["old.txt", "new.txt"])
  // A write of the edit tool names the file it wrote.
  assert.deepEqual(extractWrittenPaths("write", { filePath: "/tmp/opencode/note.md" }), [
    "/tmp/opencode/note.md",
  ])
})

test("pre-commit approved_content_changed lists the exact changed paths between approved and staged trees", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  writeFileSync(join(repo, "alpha.ts"), "export const a = 1\n", "utf8")
  writeFileSync(join(repo, "beta.ts"), "export const b = 1\n", "utf8")
  await gitCommitApprove(store, repo, ["alpha.ts", "beta.ts"], { sessionId: "ses_diff" })

  // Modify alpha.ts after approval and stage both paths.
  writeFileSync(join(repo, "alpha.ts"), "export const a = 2\n", "utf8")
  git(repo, ["add", "alpha.ts", "beta.ts"])

  const outcome = await runPreCommitHook(store, engine, repo, {
    ...process.env,
    RATTORNEY_SESSION_ID: "ses_diff",
  })
  assert.equal(outcome.exitCode, 1)
  assert.match(outcome.stderr ?? "", /The approved content changed after the approval\./)
  assert.match(outcome.stderr ?? "", /Changed paths between approved tree and staged tree:/)
  assert.match(outcome.stderr ?? "", /M\s+alpha\.ts/)
  assert.doesNotMatch(outcome.stderr ?? "", /beta\.ts/)
})

test("commit approve --staged approves staged paths explicitly, refuses when empty, and bare refusal lists staged files", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // Nothing staged: --staged refuses cleanly.
  const emptyStaged = await runCliCapture(["commit", "approve", "--staged", "--repo", repo], store)
  assert.equal(emptyStaged.code, 2)
  assert.match(emptyStaged.err, /no staged paths/i)

  writeFileSync(join(repo, "staged-a.ts"), "export const x = 1\n", "utf8")
  writeFileSync(join(repo, "unstaged-b.ts"), "export const y = 2\n", "utf8")
  git(repo, ["add", "staged-a.ts"])

  // Bare commit approve lists currently staged paths and suggests --staged.
  const bare = await runCliCapture(["commit", "approve", "--repo", repo], store)
  assert.equal(bare.code, 2)
  assert.match(bare.err, /--staged/)
  assert.match(bare.err, /staged-a\.ts/)
  assert.doesNotMatch(bare.err, /unstaged-b\.ts/)

  // --staged approves only the staged tree/paths and passes pre-commit even with unstaged edits.
  writeFileSync(join(repo, "staged-a.ts"), "export const x = 999 // unstaged edit\n", "utf8")
  const approved = await runCliCapture(["commit", "approve", "--staged", "--repo", repo, "--session", "ses_staged"], store)
  assert.equal(approved.code, 0, approved.err)
  assert.match(approved.out, /for 1 path\(s\)/)

  const preCommit = await runPreCommitHook(store, engine, repo, {
    ...process.env,
    RATTORNEY_SESSION_ID: "ses_staged",
  })
  assert.equal(preCommit.exitCode, 0, preCommit.stderr)
})
}
