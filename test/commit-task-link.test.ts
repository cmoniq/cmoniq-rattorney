import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  gitCommitApprove,
  runCli,
  runPostCommitHook,
  runPreCommitHook,
  type WorkIncidentView,
  type WorkLinkPort,
  type WorkTaskView,
  type WorkWriteOptions,
  type WorkWriteResult,
} from "../src/index.js"
import { contractEngineFor } from "../src/adapters/requirement-lookup.js"

/**
 * The work items, in memory.
 *
 * Only the methods the linking layer calls are here: the test asks whether the hook path
 * links the commit to the task, not how the work engine stores a task.
 */
class FakeWorkEngine implements WorkLinkPort {
  tasks = new Map<string, WorkTaskView>()

  /** The task as it stands now. */
  task(id: string): WorkTaskView {
    const task = this.tasks.get(id)
    assert.ok(task, `task ${id} is missing`)
    return task
  }

  async listTasks(): Promise<WorkTaskView[]> {
    return [...this.tasks.values()]
  }

  async getTask(id: string): Promise<WorkTaskView | undefined> {
    return this.tasks.get(id)
  }

  async updateTask(
    id: string,
    patch: { requestIds?: string[]; commits?: string[] },
    _opts?: WorkWriteOptions,
  ): Promise<WorkWriteResult> {
    const task = this.tasks.get(id)
    if (!task) return { ok: false, reason: "not-found" }
    const next: WorkTaskView = { ...task, ...patch }
    this.tasks.set(id, next)
    return { ok: true, value: next }
  }

  async renewLease(_params: {
    taskId: string
    sessionId: string
    leaseMs?: number
    now?: Date
  }): Promise<WorkWriteResult> {
    return { ok: true }
  }

  async getIncident(_id: string): Promise<WorkIncidentView | undefined> {
    return undefined
  }

  async updateIncident(
    _id: string,
    _patch: { requestIds?: string[]; commits?: string[] },
    _opts?: WorkWriteOptions,
  ): Promise<WorkWriteResult> {
    return { ok: false, reason: "not-found" }
  }
}

/** Run git in the scratch repository. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A scratch repository with one commit, without any hook of the machine. */
function initScratchRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-link-")))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test User"])
  git(dir, ["config", "user.email", "test@localhost"])
  // Disable any global core.hooksPath inside the scratch repo so our hook calls are direct.
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

test("the post-commit hook links the commit to the task of the request", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:a", {
    id: "task:a",
    title: "Task a",
    status: "ongoing",
    project: "rattorney",
    requestIds: [],
    commits: [],
  })
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Add feature.txt for the task.", repo })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [
      {
        title: "Add feature.txt",
        "requested-action": "add feature.txt",
        "expected-result": "feature.txt exists",
        taskId: "task:a",
      },
    ],
  })
  assert.equal(read.ok, true)
  const requestId = read.raisedIds![0]

  await engine.recordWrittenPaths("ses_1", ["feature.txt"])
  await engine.recordValidation({
    session: "ses_1",
    requestId,
    verdict: "completed",
    expectedResult: "feature.txt exists",
    evidence: "the file holds the content",
  })

  writeFileSync(join(repo, "feature.txt"), "hello\n", "utf8")
  git(repo, ["add", "feature.txt"])
  await gitCommitApprove(store, repo, ["feature.txt"], { requestId, sessionId: "ses_1" })
  const pre = await runPreCommitHook(store, engine, repo)
  assert.equal(pre.exitCode, 0)

  git(repo, ["commit", "-m", "add feature", "--", "feature.txt"])
  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const post = await runPostCommitHook(store, engine, repo)
  assert.equal(post.exitCode, 0)
  assert.equal(post.conclusion?.requestId, requestId)

  // The hook path links the commit to the task of the request - not only the engine call.
  assert.deepEqual(work.task("task:a").commits, [headSha])
  // The task stays open: the commit is a fact about the work, not its end.
  assert.equal(work.task("task:a").status, "ongoing")
})

test("runCli wires WorkEngine so request reading and hook post-commit link requests and commits to tasks (SRQ-RAT-013)", async (t) => {
  const repo = initScratchRepo()
  const prevCwd = process.cwd()
  t.after(() => {
    process.chdir(prevCwd)
    rmSync(repo, { recursive: true, force: true })
  })
  git(repo, ["config", "rattorney.commitGate", "true"])

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({
    project: "rattorney",
    title: "Link commits through CLI post-commit",
    body: "Verify main.ts passes WorkEngine to RequestContractEngine.",
    verification: [{ check: "commit recorded on task" }],
  })
  assert.equal(created.ok, true)
  const taskId = created.value!.id

  const claimed = await work.claimTask({ taskId, sessionId: "ses_cli_link" })
  assert.equal(claimed.ok, true)

  const directEngine = new RequestContractEngine(store, work)
  await directEngine.recordPrompt({ session: "ses_cli_link", prompt: "Implement CLI commit link.", repo })

  process.chdir(repo)
  const readingJson = JSON.stringify({
    requests: [
      {
        title: "Add feature.txt",
        "requested-action": "add feature.txt",
        "expected-result": "feature.txt exists",
      },
    ],
  })
  const readCode = await runCli(["request", "reading", "--session", "ses_cli_link", "--json", readingJson], store)
  assert.equal(readCode, 0)

  const record = await directEngine.currentRecord("ses_cli_link")
  assert.ok(record && record.requests.length === 1)
  const requestId = record.requests[0].id
  // Single active claim must be inherited by runCli request reading via WorkLinker.
  assert.equal(record.requests[0].reading?.taskId, taskId)

  await directEngine.recordWrittenPaths("ses_cli_link", ["feature.txt"])
  await directEngine.recordValidation({
    session: "ses_cli_link",
    requestId,
    verdict: "completed",
    expectedResult: "feature.txt exists",
    evidence: "feature.txt written",
  })

  writeFileSync(join(repo, "feature.txt"), "cli-linked\n", "utf8")
  git(repo, ["add", "feature.txt"])
  await gitCommitApprove(store, repo, ["feature.txt"], { requestId, sessionId: "ses_cli_link" })
  const pre = await runPreCommitHook(store, directEngine, repo, { RATTORNEY_SESSION_ID: "ses_cli_link" })
  assert.equal(pre.exitCode, 0)

  git(repo, ["commit", "-m", "add feature via cli hook", "--", "feature.txt"])
  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()

  const postCode = await runCli(["hook", "post-commit"], store)
  assert.equal(postCode, 0)

  const updated = await work.getTask(taskId)
  assert.ok(updated)
  assert.deepEqual(updated.requestIds, [requestId])
  assert.deepEqual(updated.commits, [headSha])
  assert.equal(updated.status, "ongoing")
})

test("contractEngineFor wires WorkEngine so HTTP server engines link requests and commits to tasks (SRQ-RAT-013)", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({
    project: "rattorney",
    title: "Link commits through HTTP server engine",
    body: "Verify contractEngineFor passes WorkEngine to RequestContractEngine.",
    verification: [{ check: "commit recorded on task" }],
  })
  assert.equal(created.ok, true)
  const taskId = created.value!.id
  assert.equal((await work.claimTask({ taskId, sessionId: "ses_http_link" })).ok, true)

  const engine = contractEngineFor(store, repo, work)
  await engine.recordPrompt({ session: "ses_http_link", prompt: "Record HTTP commit.", repo })
  const read = await engine.recordReading({
    session: "ses_http_link",
    requests: [
      {
        title: "Add http.txt",
        "requested-action": "add http.txt",
        "expected-result": "http.txt exists",
      },
    ],
  })
  assert.equal(read.ok, true)
  const requestId = read.raisedIds![0]
  await engine.recordValidation({
    session: "ses_http_link",
    requestId,
    verdict: "completed",
    expectedResult: "http.txt exists",
    evidence: "verified",
  })

  const concluded = await engine.concludeByCommit({
    requestId,
    sessionId: "ses_http_link",
    commitSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
  })
  assert.equal(concluded, true)

  const updated = await work.getTask(taskId)
  assert.ok(updated)
  assert.deepEqual(updated.requestIds, [requestId])
  assert.deepEqual(updated.commits, ["deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"])
})
