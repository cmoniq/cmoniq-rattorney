/**
 * The diff of a task: what changed in it after a time.
 *
 * Proves TST-RAT-142 — the system requirement whose proof this suite carries.
 */
import test from "node:test"
import assert from "node:assert/strict"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  readTaskHistory,
  RequestContractEngine,
  runCli,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
  type Store,
} from "../src/index.js"
import { captureStreams } from "./cli-capture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"

/** The diff as the reader receives it. */
interface Diff {
  id: string
  since: string
  currentSince: string
  changedFields: string[]
  current: { title?: string; status?: string; body?: string; chain?: string }
  changes: Array<{ at: string; session?: string; fields: string[] }>
}

/**
 * Run the CLI and capture what it wrote.
 *
 * The JSON and the Markdown go to stdout, the refusals to stderr; both streams are captured.
 */
async function runCliCaptureBoth(
  argv: string[],
  store: Store,
): Promise<{ code: number; out: string; err: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, out: capture.stdout.join(""), err: capture.stderr.join("") }
  } finally {
    capture.restore()
  }
}

/** The text of the first content block of a tool result. */
function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return first.text ?? ""
}

/**
 * Wait for the clock to move past the current millisecond.
 *
 * The times of a task are ISO strings with a millisecond resolution. A change in the
 * same millisecond as the creation would be as old as the creation, and a diff that
 * measures against the creation would not name it.
 */
async function waitForNextMillisecond(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5))
}

/**
 * A task with two changes after its creation, and the time it was created at.
 *
 * The reference time of the diff is the creation: both changes are after it.
 */
async function makeTaskWithChanges(store: Store): Promise<{ id: string; since: string }> {
  const work = new WorkEngine(store)
  const id = "task:2026-12-07-diff"
  await work.createTask({
    id,
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })
  const history = await readTaskHistory(store, id)
  assert.ok(history, "the task has a history")
  await waitForNextMillisecond()
  await work.updateTask(id, { title: "The second title" }, { sessionId: "ses_diff" })
  await work.updateTask(id, { body: "The second body" }, { sessionId: "ses_diff" })
  return { id, since: history.current.at }
}

test("the diff shows only what changed after the time", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)

  const res = await runCliCaptureBoth(["task", "show", id, "--diff", "--since", since], store)
  assert.equal(res.code, 0, res.err)
  const diff = parseMarkedJson(res.out) as Diff
  assert.deepEqual(diff.changedFields, ["title", "body"], "the diff names the fields that changed")
  assert.equal(diff.current.title, "The second title", "the diff carries the value now")
  assert.equal(diff.current.body, "The second body")
  assert.equal(diff.changes.length, 2, "the diff names both changes")
  assert.deepEqual(diff.changes[0]?.fields, ["title"])
  assert.equal(diff.changes[0]?.session, "ses_diff", "the change names the session that made it")
  assert.deepEqual(diff.changes[1]?.fields, ["body"])
  assert.ok(diff.currentSince, "the diff names the time of the state now")
})

test("the diff of a task that changed nothing after the time is empty", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)
  const history = await readTaskHistory(store, id)
  assert.ok(history)

  const res = await runCliCaptureBoth(
    ["task", "show", id, "--diff", "--since", history.current.at],
    store,
  )
  assert.equal(res.code, 0, res.err)
  const diff = parseMarkedJson(res.out) as Diff
  assert.deepEqual(diff.changedFields, [], "no field changed after the last change")
  assert.equal(diff.changes.length, 0, "no change is after the last change")
})

test("a read without the option is the full record", async () => {
  const store = new MemoryStore()
  const { id } = await makeTaskWithChanges(store)

  const res = await runCliCaptureBoth(["task", "show", id], store)
  assert.equal(res.code, 0, res.err)
  const record = parseMarkedJson(res.out) as {
    title: string
    body: string
    verification: Array<{ check: string }>
    currentSince: string
  }
  assert.equal(record.title, "The second title", "the record holds the whole task")
  assert.equal(record.body, "The second body")
  assert.equal(record.verification.length, 1, "the record holds the checklist")
  assert.ok(record.currentSince, "the record names the time of the state now")

  const asMarkdown = await runCliCaptureBoth(["task", "show", id, "--md"], store)
  assert.equal(asMarkdown.code, 0, asMarkdown.err)
  assert.match(asMarkdown.out, /- current since: /)
  assert.match(asMarkdown.out, /The second body/)
})

test("the diff of the command line reads in Markdown", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)

  const res = await runCliCaptureBoth(["task", "show", id, "--diff", "--since", since, "--md"], store)
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /# Changes of The second title/)
  assert.match(res.out, /- changed: title, body/)
  assert.match(res.out, /## The changes after that time/)
  assert.match(res.out, /ses_diff/)
})

test("the command line refuses a half given option", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)

  const withoutTime = await runCliCaptureBoth(["task", "show", id, "--diff"], store)
  assert.equal(withoutTime.code, 2)
  assert.match(withoutTime.err, /--diff needs --since/)

  const withoutDiff = await runCliCaptureBoth(["task", "show", id, "--since", since], store)
  assert.equal(withoutDiff.code, 2)
  assert.match(withoutDiff.err, /--since <time> needs --diff/)

  const unreadable = await runCliCaptureBoth(["task", "show", id, "--diff", "--since", "yesterday"], store)
  assert.equal(unreadable.code, 2)
  assert.match(unreadable.err, /is not one/)
})

test("the MCP tool shows the diff of a task", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_diff",
    warn: () => {},
  }
  const { id, since } = await makeTaskWithChanges(store)

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_task", arguments: { id, diff: true, since } },
    },
    deps,
  )
  assert.ok(res, "the handler answered")
  const diff = parseMarkedJson(toolText(res)) as Diff
  assert.deepEqual(diff.changedFields, ["title", "body"], "the tool names the fields that changed")
  assert.equal(diff.changes.length, 2)

  const full = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_task", arguments: { id } },
    },
    deps,
  )
  assert.ok(full, "the handler answered")
  const record = parseMarkedJson(toolText(full)) as { title: string; currentSince: string }
  assert.equal(record.title, "The second title", "a read without the option is the full record")
  assert.ok(record.currentSince, "the record names the time of the state now")
})
