/**
 * The history of a task: every earlier version of it, in the order of the changes.
 *
 * Proves TST-RAT-135, TST-RAT-136 — the system requirements whose proof this suite carries.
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
import { REPO, makeClient, portOf, scratchDir, startBoard } from "./offline-fixtures.js"

/** Run the CLI and capture what it wrote to stdout - the Markdown path writes there directly. */
async function runCliStdout(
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

test("a change keeps the earlier version with the time and the session of the change", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:2026-12-05-history",
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })

  const changed = await work.updateTask(
    "task:2026-12-05-history",
    { title: "The second title" },
    { sessionId: "ses_change" },
  )
  assert.ok(changed.ok && changed.value)

  const history = await readTaskHistory(store, "task:2026-12-05-history")
  assert.ok(history, "the task has a history")
  assert.equal(history.versions.length, 1, "the change kept the earlier version")
  const version = history.versions[0]
  assert.ok(version)
  assert.equal(version.title, "The first title", "the version holds the earlier title")
  assert.equal(version.body, "The first body", "the version holds the earlier body")
  assert.equal(version.verification.length, 1)
  assert.equal(version.session, "ses_change", "the version names the session of the change")
  assert.equal(new Date(version.at).toISOString(), version.at, "the version names the time of the change")
  assert.equal(history.current.title, "The second title", "the current state is the new one")
  assert.equal(history.current.at, version.at, "the current state began with the last change")
})

test("changing predecessors (blockedBy) preserves the earlier version (SRQ-RAT-135)", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:2026-12-05-pred-a",
    title: "Predecessor A",
    project: "demo",
  })
  await work.createTask({
    id: "task:2026-12-05-pred-target",
    title: "Target task",
    project: "demo",
  })

  const updated = await work.updateTask(
    "task:2026-12-05-pred-target",
    { blockedBy: ["task:2026-12-05-pred-a"] },
    { sessionId: "ses_pred" },
  )
  assert.ok(updated.ok && updated.value, updated.detail)

  const history = await readTaskHistory(store, "task:2026-12-05-pred-target")
  assert.ok(history)
  assert.equal(history.versions.length, 1, "changing predecessors kept the earlier version")
  assert.deepEqual(history.versions[0]?.blockedBy ?? [], [])
  assert.equal(history.versions[0]?.session, "ses_pred")
  assert.deepEqual(history.current.blockedBy, ["task:2026-12-05-pred-a"])
})

test("several changes keep every earlier version in the order of the changes", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:2026-12-05-order",
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })

  await work.updateTask("task:2026-12-05-order", { title: "The second title" }, { sessionId: "ses_a" })
  await work.updateTask("task:2026-12-05-order", { body: "The second body" }, { sessionId: "ses_b" })
  const checked = await work.updateVerification({
    taskId: "task:2026-12-05-order",
    index: 1,
    status: "passed",
    comment: "the proof",
    sessionId: "ses_c",
  })
  assert.ok(checked.ok && checked.value, checked.detail)
  await work.updateTask("task:2026-12-05-order", { chain: "demo-chain" }, { sessionId: "ses_d" })

  const history = await readTaskHistory(store, "task:2026-12-05-order")
  assert.ok(history)
  assert.equal(history.versions.length, 4, "every change kept its earlier version")
  assert.deepEqual(
    history.versions.map((version) => version.title),
    ["The first title", "The second title", "The second title", "The second title"],
    "the versions read from the oldest to the newest",
  )
  assert.deepEqual(
    history.versions.map((version) => version.body),
    ["The first body", "The first body", "The second body", "The second body"],
  )
  assert.deepEqual(
    history.versions.map((version) => version.verification[0]?.status),
    ["pending", "pending", "pending", "passed"],
    "the check joined the history when it was recorded",
  )
  assert.equal(history.versions[3]?.chain, undefined, "the chain was empty before the last change")
  assert.equal(history.current.chain, "demo-chain")
  assert.equal(history.current.verification[0]?.status, "passed")
  assert.equal(history.current.verification[0]?.comment, "the proof")
})

test("a note leaves the history as it was - it changes no tracked field", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({ id: "task:2026-12-05-note", title: "A task", project: "demo" })
  await work.updateTask("task:2026-12-05-note", { title: "Another title" }, { sessionId: "ses_a" })

  const before = await readTaskHistory(store, "task:2026-12-05-note")
  assert.ok(before)
  await work.addTaskNote({ taskId: "task:2026-12-05-note", text: "a note", kind: "info" })
  const after = await readTaskHistory(store, "task:2026-12-05-note")
  assert.ok(after)
  assert.deepEqual(
    after.versions.map((version) => version.at),
    before.versions.map((version) => version.at),
    "the note added no version",
  )
})

test("the claim and the release move the status, so both are versions", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({ id: "task:2026-12-05-claim", title: "A task", project: "demo" })

  const claimed = await work.claimTask({ taskId: "task:2026-12-05-claim", sessionId: "ses_claim" })
  assert.ok(claimed.ok)
  const released = await work.releaseTask({ taskId: "task:2026-12-05-claim", sessionId: "ses_claim" })
  assert.ok(released.ok)

  const history = await readTaskHistory(store, "task:2026-12-05-claim")
  assert.ok(history)
  assert.equal(history.versions.length, 2, "the claim and the release kept their earlier versions")
  assert.equal(history.versions[0]?.status, "open", "the task was open before the claim")
  assert.equal(history.versions[1]?.status, "ongoing", "the task was claimed before the release")
  assert.equal(history.current.status, "open")
})

test("several changes while the board is down reach the board with every earlier version", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })
  const work = new WorkEngine(store)

  // The task exists while the board is up.
  await work.createTask({
    id: "task:offline:history",
    title: "The first title",
    project: "demo",
    body: "The first body",
  })
  await server.close()

  // Three changes while the board is down.
  await work.updateTask("task:offline:history", { title: "The second title" }, { sessionId: "ses_offline_a" })
  await work.updateTask("task:offline:history", { title: "The third title" }, { sessionId: "ses_offline_b" })
  await work.updateTask("task:offline:history", { body: "The body of the third title" }, { sessionId: "ses_offline_c" })

  // The checkout reads what it wrote: the versions are there before the sync.
  const offline = await readTaskHistory(store, "task:offline:history")
  assert.ok(offline)
  assert.equal(offline.versions.length, 3, "the offline changes kept their earlier versions")

  // The board comes back and the sync hands the queued write over.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync({ repoKeys: [REPO] })
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.rejected, 0)

  // The board holds every earlier version of the task.
  const doc = await board.getTask("task:offline:history")
  assert.ok(doc, "the task reached the board")
  assert.equal(doc.value.versions?.length, 3, "the board holds the versions of the offline changes")
  assert.deepEqual(
    doc.value.versions?.map((version) => version.title),
    ["The first title", "The second title", "The third title"],
  )
  assert.deepEqual(
    doc.value.versions?.map((version) => version.session),
    ["ses_offline_a", "ses_offline_b", "ses_offline_c"],
    "the board holds the session of every offline change",
  )
})

test("the command line shows the history in the order of the changes", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:cli:history",
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })
  await work.updateTask("task:cli:history", { title: "The second title" }, { sessionId: "ses_cli" })

  const asJson = await runCliStdout(["task", "history", "task:cli:history"], store)
  assert.equal(asJson.code, 0, asJson.err)
  const history = parseMarkedJson(asJson.out) as {
    versions: Array<{ title: string; session?: string }>
    current: { title: string }
  }
  assert.equal(history.versions.length, 1)
  assert.equal(history.versions[0]?.title, "The first title")
  assert.equal(history.versions[0]?.session, "ses_cli")
  assert.equal(history.current.title, "The second title")

  const asMarkdown = await runCliStdout(["task", "history", "task:cli:history", "--md"], store)
  assert.equal(asMarkdown.code, 0, asMarkdown.err)
  assert.match(asMarkdown.out, /# History of The second title/)
  assert.match(asMarkdown.out, /## Version 1 — until .+changed by session ses_cli/)
  assert.match(asMarkdown.out, /## Current — since /)
})

test("the MCP tool shows the history of a task", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_history",
    warn: () => {},
  }
  await work.createTask({ id: "task:mcp:history", title: "The first title", project: "demo" })
  await work.updateTask("task:mcp:history", { title: "The second title" }, { sessionId: "ses_mcp" })

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_task_history", arguments: { id: "task:mcp:history" } },
    },
    deps,
  )
  assert.ok(res, "the handler answered")
  const history = parseMarkedJson(toolText(res)) as {
    versions: Array<{ title: string; session?: string }>
    current: { title: string }
  }
  assert.equal(history.versions.length, 1)
  assert.equal(history.versions[0]?.title, "The first title")
  assert.equal(history.versions[0]?.session, "ses_mcp")
  assert.equal(history.current.title, "The second title")
})
