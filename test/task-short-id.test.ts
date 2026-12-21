import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  resolveShortTaskId,
  resolveTaskId,
  shortTaskHash,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { runCliCapture, parseMarkedJson } from "./work-cli-helpers.js"
import { makeClient, scratchDir, startBoard, task } from "./offline-fixtures.js"

/**
 * The short id of a task and the commands that accept it.
 *
 * Proves SRQ-RAT-138 — the row that says what rattorney does when a short id names more
 * than one task.
 */

/** The first characters two task ids share in their hash - the prefix that names both. */
function findAmbiguousPrefix(ids: string[]): { prefix: string; ids: string[] } {
  const hashes = ids.map((id) => shortTaskHash(id))
  for (let length = 1; length <= 6; length += 1) {
    const groups = new Map<string, string[]>()
    hashes.forEach((hash, index) => {
      const key = hash.slice(0, length)
      groups.set(key, [...(groups.get(key) ?? []), ids[index]])
    })
    for (const [key, group] of groups) {
      if (group.length > 1) return { prefix: `t-${key}`, ids: group }
    }
  }
  throw new Error("no prefix names two of the tasks")
}

async function fill(store: MemoryStore, ids: string[]): Promise<void> {
  const engine = new WorkEngine(store)
  for (const id of ids) {
    await engine.createTask({ id, title: `The task ${id}`, project: "rattorney" })
  }
}

test("the short id of a task is derived from its full id", () => {
  assert.equal(deriveShortTaskId("task:2026-11-27-antigravity-phase-2"), "t-d91661")
  assert.equal(deriveShortTaskId("task:2026-12-05-short-id"), "t-3f769c")
})

test("every task is shown with its short id", async () => {
  const store = new MemoryStore()
  await fill(store, ["task:2026-12-05-short-id"])

  const list = await runCliCapture(["task", "list"], store)
  assert.equal(list.code, 0)
  assert.equal(parseMarkedJson(list.out)[0].shortId, "t-3f769c")

  const ready = await runCliCapture(["task", "ready"], store)
  assert.equal(ready.code, 0)
  assert.equal(parseMarkedJson(ready.out)[0].shortId, "t-3f769c")

  const create = await runCliCapture(
    ["task", "create", "--project", "rattorney", "--title", "Another task"],
    store,
  )
  assert.equal(create.code, 0)
  assert.match(parseMarkedJson(create.out).shortId, /^t-[0-9a-f]{6}$/)

  const show = await runCliCapture(["task", "show", "task:2026-12-05-short-id"], store)
  assert.equal(show.code, 0)
  assert.equal(parseMarkedJson(show.out).shortId, "t-3f769c")
})

test("a task can be named by its short id and by a longer prefix of it", async () => {
  const store = new MemoryStore()
  await fill(store, ["task:2026-12-05-short-id"])
  const longer = `t-${shortTaskHash("task:2026-12-05-short-id").slice(0, 7)}`

  const byShort = await runCliCapture(["task", "show", "t-3f769c"], store)
  assert.equal(byShort.code, 0)
  assert.equal(parseMarkedJson(byShort.out).id, "task:2026-12-05-short-id")

  const byLonger = await runCliCapture(["task", "show", longer], store)
  assert.equal(byLonger.code, 0)
  assert.equal(parseMarkedJson(byLonger.out).id, "task:2026-12-05-short-id")

  const claim = await runCliCapture(["task", "claim", "t-3f769c", "--session", "ses_test"], store)
  assert.equal(claim.code, 0)
  assert.equal(parseMarkedJson(claim.out).id, "task:2026-12-05-short-id")
})

test("a short id that names more than one task is refused and names the tasks", async () => {
  const store = new MemoryStore()
  const ids = Array.from({ length: 24 }, (_, index) => `task:2026-12-05-ambiguous-${index}`)
  await fill(store, ids)
  const ambiguous = findAmbiguousPrefix(ids)

  const show = await runCliCapture(["task", "show", ambiguous.prefix], store)
  assert.equal(show.code, 1)
  assert.match(show.err, /names \d+ tasks/)
  for (const id of ambiguous.ids) assert.match(show.err, new RegExp(id.replace(/[:]/g, ":")))
  assert.match(show.err, /A longer prefix of the short id names one of them/)
})

test("a short id that names no task is refused with the nearest task", async () => {
  const store = new MemoryStore()
  await fill(store, ["task:2026-12-05-short-id"])

  const show = await runCliCapture(["task", "show", "t-ffffff"], store)
  assert.equal(show.code, 1)
  assert.match(show.err, /No task has the short id t-ffffff/)
  assert.match(show.err, /The nearest is t-[0-9a-f]{6} \(task:2026-12-05-short-id\)/)
})

test("the resolution of a short id names the task it belongs to", () => {
  const tasks = [
    { id: "task:2026-12-05-short-id", title: "A" },
    { id: "task:2026-12-05-other", title: "B" },
  ] as never[]
  const resolution = resolveShortTaskId(tasks, "t-3f769c")
  assert.equal(resolution.ok, true)
  assert.equal(resolution.id, "task:2026-12-05-short-id")
})

test("the MCP server names a task by its short id and refuses an ambiguous one", async () => {
  const store = new MemoryStore()
  const ids = [
    ...Array.from({ length: 24 }, (_, index) => `task:2026-12-05-ambiguous-${index}`),
    "task:2026-12-05-short-id",
  ]
  await fill(store, ids)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_test",
    warn: () => {},
  }
  const call = async (id: string): Promise<JsonRpcResponse> => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { id } } },
      deps,
    )
    assert.ok(res, "the server answered")
    return res
  }

  const found = await call("t-3f769c")
  const text = (found.result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ""
  assert.match(text, /2026-12-05-short-id/)
  assert.match(text, /"shortId": "t-3f769c"/)

  const ambiguous = findAmbiguousPrefix(ids)
  const refused = await call(ambiguous.prefix)
  assert.ok(refused.error, "the call is refused")
  assert.equal(refused.error?.code, -32602)
  assert.match(refused.error?.message ?? "", /names \d+ tasks/)
})

test("the offline cache resolves a short id like the board does", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })
  await store.putTask(task("task:offline:short-id"))
  await server.close()

  const engine = new WorkEngine(store)
  const resolved = await resolveTaskId(store, deriveShortTaskId("task:offline:short-id"))
  assert.equal(resolved, "task:offline:short-id")
  const found = await engine.getTask(resolved)
  assert.equal(found?.id, "task:offline:short-id")
})
