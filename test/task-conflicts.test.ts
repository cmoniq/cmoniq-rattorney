/** Proves TST-RAT-208, TST-RAT-223 and TST-RAT-224: conflicting tasks know each other, and one waits while the other is worked on. */
import assert from "node:assert/strict"
import test from "node:test"
import { deriveShortTaskId, MemoryStore, readTaskHistory, startRattorneyHttpServer, type Store, type Task, WorkEngine } from "../src/index.js"
import { ConflictError } from "../src/store/types.js"
import { callTool } from "./mcp-tool-caller.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { MINUTE, storeWithTaskWrites } from "./work-helpers.js"

const A = "task:2026-12-30-parser"
const B = "task:2026-12-30-reader"
const C = "task:2026-12-30-writer"
const NOBODY = "task:2026-12-30-nobody"
const SUPERVISE_KEY = "supervise-write-key-conflicts-01"

interface Answer {
  readonly refused: boolean
  readonly text: string
}

/** One way to write a task, the way its caller uses it. */
interface Face {
  /** How a caller names a task in a list: agents and people use short ids, a program sends full ones. */
  name(id: string): string
  create(store: Store, conflictsWith: readonly string[]): Promise<Answer>
  update(store: Store, id: string, conflictsWith: readonly string[]): Promise<Answer>
  claim(store: Store, id: string, session: string, more?: { parallel?: boolean }): Promise<Answer>
}

async function overHttp(store: Store, method: string, path: string, body?: unknown): Promise<Answer & { readonly status: number }> {
  const server = await startRattorneyHttpServer({
    store,
    token: "full-key-conflicts-01",
    superviseToken: SUPERVISE_KEY,
    host: "127.0.0.1",
    port: 0,
  })
  try {
    const response = await fetch(`${server.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${SUPERVISE_KEY}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { refused: !response.ok, status: response.status, text: await response.text() }
  } finally {
    await server.close()
  }
}

async function overCli(store: Store, ...argv: string[]): Promise<Answer> {
  const { code, out, err } = await runCliCapture(argv, store)
  return { refused: code !== 0, text: `${out}${err}` }
}

const FACES: Record<string, Face> = {
  "the MCP server": {
    name: deriveShortTaskId,
    create: (store, conflictsWith) => callTool(store, "create_task", { title: "New", project: "demo", conflictsWith }),
    update: (store, id, conflictsWith) => callTool(store, "update_task", { id, conflictsWith }),
    claim: (store, id, session, more) => callTool(store, "claim_task", { id, session, ...more }),
  },
  "the command line": {
    name: deriveShortTaskId,
    create: (store, conflictsWith) =>
      overCli(store, "task", "create", "--project", "demo", "--title", "New", "--conflicts-with", conflictsWith.join(",")),
    update: (store, id, conflictsWith) =>
      overCli(store, "task", "update", id, ...(conflictsWith.length > 0 ? ["--conflicts-with", conflictsWith.join(",")] : ["--clear-conflicts-with"])),
    claim: (store, id, session, more) =>
      overCli(store, "task", "claim", id, "--session", session, ...(more?.parallel ? ["--parallel"] : [])),
  },
  "the HTTP interface": {
    name: (id) => id,
    create: (store, conflictsWith) => overHttp(store, "POST", "/supervise/tasks", { title: "New", project: "demo", conflictsWith }),
    update: (store, id, conflictsWith) => overHttp(store, "PATCH", `/supervise/tasks/${id}`, { conflictsWith }),
    claim: (store, id, sessionId, more) => overHttp(store, "POST", `/supervise/tasks/${id}/claim`, { sessionId, ...more }),
  },
}

async function seed(...conflicts: Array<[string, string]>): Promise<{ store: MemoryStore; work: WorkEngine }> {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  for (const id of [A, B, C]) {
    // The parser belongs to another project: a conflict does not end at the border of a project.
    const created = await work.createTask({ id, title: `Change ${id}`, project: id === A ? "library" : "demo" })
    assert.ok(created.ok, created.detail)
  }
  for (const [id, other] of conflicts) assert.ok((await work.updateTask(id, { conflictsWith: [other] })).ok)
  return { store, work }
}

const taskOf = async (store: Store, id: string): Promise<Task> => (await store.getTask(id))!.value
const conflictsOf = async (store: Store, id: string) => (await taskOf(store, id)).conflictsWith ?? []
const allTasks = async (store: Store) => (await store.listTasks()).map((doc) => doc.value)
const readyTasks = async (store: Store) =>
  parseMarkedJson<Task[]>((await callTool(store, "list_ready_tasks", { project: "demo" })).text).map((task) => task.id).sort()

/** The inner store, where a write on one task first asks `before`. */
const interruptedStore = (inner: MemoryStore, taskId: string, before: () => void): Store =>
  storeWithTaskWrites(inner, async (task, rev) => {
    if (task.id === taskId) before()
    return inner.putTaskIfMatch(task, rev)
  })

for (const [name, face] of Object.entries(FACES)) {
  test(`${name} records a conflict on both tasks, and clears both sides (SRQ-RAT-223)`, async () => {
    const { store } = await seed()

    const created = await face.create(store, [face.name(A), B])
    assert.ok(!created.refused, created.text)
    const added = (await allTasks(store)).find((task) => task.title === "New")!
    assert.deepEqual(added.conflictsWith, [A, B])
    assert.deepEqual(await conflictsOf(store, A), [added.id])
    assert.deepEqual(await conflictsOf(store, B), [added.id])

    const changed = await face.update(store, added.id, [face.name(C)])
    assert.ok(!changed.refused, changed.text)
    assert.deepEqual(await Promise.all([added.id, A, B, C].map((id) => conflictsOf(store, id))), [[C], [], [], [added.id]])

    const cleared = await face.update(store, C, [])
    assert.ok(!cleared.refused, cleared.text)
    const related = (await allTasks(store)).filter((task) => "conflictsWith" in task)
    assert.deepEqual(related, [], "no task still carries the field")
  })

  test(`${name} refuses an unknown task and the task itself, and writes nothing (SRQ-RAT-223)`, async () => {
    const { store } = await seed()
    const before = await allTasks(store)
    for (const entries of [[NOBODY], [A, "t-000000"]]) {
      const created = await face.create(store, entries)
      assert.ok(created.refused, `created with ${entries.join(", ")}`)
      assert.ok(created.text.includes(entries.at(-1)!), created.text)
    }
    for (const [entries, named] of [[[B, NOBODY], NOBODY], [[A], A], [[face.name(A)], A]] as const) {
      const changed = await face.update(store, A, entries)
      assert.ok(changed.refused, `updated with ${entries.join(", ")}`)
      assert.ok(changed.text.includes(named), changed.text)
    }
    const several = await face.update(store, A, [NOBODY, B, "task:2026-12-30-nothing"])
    assert.ok(several.refused)
    for (const unknown of [NOBODY, "task:2026-12-30-nothing"]) assert.ok(several.text.includes(unknown), several.text)
    assert.deepEqual(await allTasks(store), before)
  })

  test(`${name} shows the relation in the answer to a write, and calls no held task open (SRQ-RAT-223)`, async () => {
    const { store, work } = await seed([B, A])
    assert.ok((await work.claimTask({ taskId: A, sessionId: "ses_first" })).ok)
    const answer = await face.update(store, B, [A, C])
    assert.ok(!answer.refused, answer.text)
    const parsed = parseMarkedJson<Task & { task?: Task; effectiveStatus?: string }>(answer.text)
    const shown = parsed.task ?? parsed
    assert.deepEqual(shown.conflictsWith, [A, C])
    assert.doesNotMatch(answer.text, /"effectiveStatus": ?"open"/)
  })

  test(`${name} refuses a claim while a conflicting task is being worked on, in either order (SRQ-RAT-224)`, async () => {
    for (const [first, second] of [[A, B], [B, A]] as const) {
      const { store, work } = await seed([B, A])
      assert.ok((await work.claimTask({ taskId: first, sessionId: "ses_first" })).ok)

      const refused = await face.claim(store, second, "ses_second")
      assert.ok(refused.refused, refused.text)
      for (const part of [first, "ses_first", "after the user has agreed", "parallel: true"]) assert.ok(refused.text.includes(part), refused.text)
      assert.equal((await taskOf(store, second)).status, "open")
      assert.ok(!(await face.claim(store, C, "ses_second")).refused, "a task without a conflict stays free")

      await work.closeTask({ taskId: first, resolution: "completed" })
      const accepted = await face.claim(store, second, "ses_second")
      assert.ok(!accepted.refused, accepted.text)
    }
  })
}

for (const name of ["the MCP server", "the HTTP interface"]) {
  test(`${name} drops no entry silently, whatever its form (SRQ-RAT-223)`, async () => {
    const { store } = await seed()
    const face = FACES[name]!
    const before = await allTasks(store)
    for (const [value, named] of [["nobody", "nobody"], [[42], "42"], [[B, { id: A }], `{"id":"${A}"}`], ["", '""']] as const) {
      for (const answer of [await face.create(store, value as never), await face.update(store, A, value as never)]) {
        assert.ok(answer.refused, `${JSON.stringify(value)} is accepted`)
        assert.ok(answer.text.replaceAll('\\"', '"').includes(named), answer.text)
      }
    }
    assert.deepEqual(await allTasks(store), before)

    const single = await face.update(store, C, B as never)
    assert.ok(!single.refused, single.text)
    assert.deepEqual(await conflictsOf(store, C), [B], "one id without a list is one entry")
  })
}

test("a task that is created with its own id among its conflicts is refused (SRQ-RAT-223)", async () => {
  const { store, work } = await seed()
  const created = await work.createTask({ id: NOBODY, title: "Itself", project: "demo", conflictsWith: [NOBODY] })
  assert.equal(created.ok, false)
  assert.match(created.detail ?? "", /names task:2026-12-30-nobody, which is the task itself/)
  assert.equal(await store.getTask(NOBODY), undefined)
})

test("get_task and task show list the relation on both tasks (SRQ-RAT-223)", async () => {
  const { store } = await seed([B, A])
  for (const [id, other] of [[A, B], [B, A]] as const) {
    assert.deepEqual(parseMarkedJson((await callTool(store, "get_task", { id })).text).conflictsWith, [other])
    assert.deepEqual(parseMarkedJson((await runCliCapture(["task", "show", id], store)).out).conflictsWith, [other])
    const markdown = (await runCliCapture(["task", "show", id, "--md"], store)).out
    assert.match(markdown, new RegExp(`conflicts with: .*${deriveShortTaskId(other)}|conflicts with: .*${other}`))
  }
})

test("the history of both tasks keeps the state before the relation (SRQ-RAT-223)", async () => {
  const { store } = await seed([B, A])
  for (const id of [A, B]) {
    const history = await readTaskHistory(store, id)
    assert.equal(history?.versions.length, 1)
    assert.deepEqual(history?.versions[0]?.conflictsWith ?? [], [])
    assert.deepEqual(history?.current.conflictsWith, [id === A ? B : A])
    const shown = await runCliCapture(["task", "history", id, "--md"], store)
    assert.ok(shown.out.includes(`- conflicts with: ${id === A ? B : A}`), shown.out + shown.err)
  }
})

test("a comparison with an earlier version shows a new, a changed and a cleared relation (SRQ-RAT-223)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T12:00:00.000Z") })
  const start = new Date(Date.now() - MINUTE).toISOString()
  const { store, work } = await seed([B, A])
  const shows = async (since: string, expected: string[]) => {
    const compared = parseMarkedJson((await callTool(store, "get_task", { id: B, diff: true, since })).text)
    assert.ok(compared.changedFields.includes("conflictsWith"), JSON.stringify(compared))
    assert.deepEqual(compared.current.conflictsWith, expected)
    const markdown = (await runCliCapture(["task", "show", B, "--md", "--diff", "--since", since], store)).out
    assert.ok(markdown.includes(`- conflicts with: ${expected.join(", ") || "none"}`), markdown)
  }
  await shows(start, [A])
  for (const next of [[A, C], []]) {
    t.mock.timers.tick(MINUTE)
    const since = new Date().toISOString()
    t.mock.timers.tick(MINUTE)
    assert.ok((await work.updateTask(B, { conflictsWith: next })).ok)
    await shows(since, next)
  }
})

test("a relation that does not reach the other task is tried again, and reported when it stays away (SRQ-RAT-223)", async () => {
  const { store } = await seed()
  let losses = 1
  const once = interruptedStore(store, A, () => {
    losses -= 1
    if (losses >= 0) throw new ConflictError(`another session changed ${A}`)
  })
  const saved = await new WorkEngine(once).updateTask(B, { conflictsWith: [A] })
  assert.ok(saved.ok)
  assert.equal(saved.warning, undefined)
  assert.deepEqual(await conflictsOf(store, A), [B])

  const neverReachesA = (inner: MemoryStore) =>
    interruptedStore(inner, A, () => {
      throw new ConflictError(`another session changed ${A}`)
    })
  const never = neverReachesA(store)
  for (const answer of [
    await FACES["the MCP server"]!.update(never, C, [A]),
    await FACES["the HTTP interface"]!.update(never, C, [A]),
    await FACES["the command line"]!.update(never, C, [B, A]),
  ]) {
    assert.ok(!answer.refused, answer.text)
    assert.ok(answer.text.includes(`is saved on ${C}, but not on ${A}`), answer.text)
  }
  assert.deepEqual(await conflictsOf(store, C), [B, A])
  for (const [name, face] of Object.entries(FACES)) {
    const created = await face.create(neverReachesA((await seed()).store), [A])
    assert.ok(!created.refused, `${name}: ${created.text}`)
    assert.match(created.text, new RegExp(`is saved on task:\\S+, but not on ${A}`), name)
  }
})

test("an entry on one of the two tasks is enough to hold back either of them (SRQ-RAT-224)", async () => {
  for (const [first, second] of [[A, B], [B, A]] as const) {
    const { store, work } = await seed()
    await store.putTask({ ...(await taskOf(store, A)), conflictsWith: [B] })
    assert.ok((await work.claimTask({ taskId: first, sessionId: "ses_first" })).ok)
    const refused = await work.claimTask({ taskId: second, sessionId: "ses_second" })
    assert.equal(refused.reason, "blocked", `${second} beside ${first}`)
  }
})

test("a conflicting task holds the other one back after its lease has ended too (SRQ-RAT-224)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T12:00:00.000Z") })
  const { store, work } = await seed([B, A])
  await work.claimTask({ taskId: A, sessionId: "ses_first", leaseMs: 10 * MINUTE })
  t.mock.timers.setTime(Date.parse("2026-12-30T13:00:00.000Z"))
  const refused = await callTool(store, "claim_task", { id: B, session: "ses_second" })
  assert.ok(refused.refused)
  assert.ok(refused.text.includes(`${A} (session ses_first)`), refused.text)
})

test("a task that is worked on already is not held back: its session renews, and an ended lease can be taken over (SRQ-RAT-224)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T12:00:00.000Z") })
  const { store, work } = await seed([B, C])
  await work.claimTask({ taskId: B, sessionId: "ses_first" })
  await work.claimTask({ taskId: C, sessionId: "ses_second", parallel: true, leaseMs: 120 * MINUTE })

  const renewed = await callTool(store, "claim_task", { id: B, session: "ses_first", leaseMinutes: 10 })
  assert.ok(!renewed.refused, renewed.text)

  t.mock.timers.tick(60 * MINUTE)
  assert.deepEqual(await readyTasks(store), [B])
  const taken = await callTool(store, "claim_task", { id: B, session: "ses_third" })
  assert.ok(!taken.refused, taken.text)
})

test("parallel: true passes a conflict for a session, and never for a worker over HTTP (SRQ-RAT-224)", async () => {
  for (const [name, face] of Object.entries(FACES)) {
    const { store, work } = await seed([B, A])
    await work.claimTask({ taskId: A, sessionId: "ses_first" })
    const answer = await face.claim(store, B, "ses_second", { parallel: true })
    assert.equal(answer.refused, name === "the HTTP interface", answer.text)
    assert.equal((await taskOf(store, B)).status, answer.refused ? "open" : "ongoing")
  }
})

test("parallel: true overrules nothing but a conflict (SRQ-RAT-224)", async () => {
  const held: Record<string, (work: WorkEngine, store: MemoryStore) => Promise<unknown>> = {
    "claimed by another session": (work) => work.claimTask({ taskId: B, sessionId: "ses_other" }),
    "reserved for another session": (_work, store) => callTool(store, "get_task", { id: B, session: "ses_other" }),
    "behind an unfinished task": (work) => work.updateTask(B, { blockedBy: [C] }),
    "handed to a person": (work) => work.updateTask(B, { handoff: { to: "human", summary: "Decide the wording" } }),
    "in the backlog": (work) => work.updateTask(B, { status: "backlog" }),
  }
  for (const [name, hold] of Object.entries(held)) {
    const { store, work } = await seed([B, A])
    await hold(work, store)
    const answer = await callTool(store, "claim_task", { id: B, session: "ses_second", parallel: true })
    assert.ok(answer.refused, `${name}: ${answer.text}`)
  }
})

test("a worker over HTTP is offered neither a reserved nor a conflicting task, and its claim answers 409 (SRQ-RAT-220, SRQ-RAT-224)", async () => {
  const { store, work } = await seed([B, A])
  const ready = async () => {
    const answer = JSON.parse((await overHttp(store, "GET", "/supervise/tasks?project=demo&ready=1")).text) as { tasks: Task[] }
    return answer.tasks.map((task) => task.id).sort()
  }
  const claim = async (id: string) => (await overHttp(store, "POST", `/supervise/tasks/${id}/claim`, { sessionId: "ses_worker" })).status
  assert.deepEqual(await ready(), [B, C])

  await callTool(store, "get_task", { id: C, session: "ses_reader" })
  await work.claimTask({ taskId: A, sessionId: "ses_first" })

  assert.deepEqual(await ready(), [])
  assert.deepEqual([await claim(B), await claim(C)], [409, 409])
})

test("two conflicting tasks are both offered until one of them is worked on (SRQ-RAT-208)", async () => {
  const { store, work } = await seed([B, C])
  assert.deepEqual(await readyTasks(store), [B, C])
  const listed = parseMarkedJson<Array<Task & { effectiveStatus: string }>>((await callTool(store, "list_tasks", { project: "demo" })).text)
  assert.deepEqual(listed.map((task) => task.effectiveStatus), ["open", "open"])
  await work.claimTask({ taskId: C, sessionId: "ses_first" })
  assert.deepEqual(await readyTasks(store), [])
})

test("an open task waits with the reason conflicting-task while its conflict is worked on (SRQ-RAT-208)", async () => {
  const { store, work } = await seed([B, A])
  const seen = async (): Promise<unknown[]> => {
    const pick = ({ effectiveStatus, holdReasons }: Task & { effectiveStatus: string; holdReasons: string[] }) => ({ effectiveStatus, holdReasons })
    const inList = (answer: { text: string }) => parseMarkedJson<Array<Parameters<typeof pick>[0]>>(answer.text).find((task) => task.id === B)!
    const http = JSON.parse((await overHttp(store, "GET", "/supervise/tasks?project=demo")).text) as { tasks: Array<Parameters<typeof pick>[0]> }
    return [
      pick(parseMarkedJson((await callTool(store, "get_task", { id: B })).text)),
      pick(inList(await callTool(store, "list_tasks", { project: "demo" }))),
      pick(inList(await overCli(store, "task", "list", "--project", "demo"))),
      pick(http.tasks.find((task) => task.id === B)!),
    ]
  }
  const ready = () => readyTasks(store)
  const free = Array(4).fill({ effectiveStatus: "open", holdReasons: [] })

  assert.deepEqual(await seen(), free)
  assert.deepEqual(await ready(), [B, C])

  await work.claimTask({ taskId: A, sessionId: "ses_first" })
  assert.deepEqual(await seen(), Array(4).fill({ effectiveStatus: "waiting", holdReasons: ["conflicting-task"] }))
  assert.deepEqual(await ready(), [C])

  await work.releaseTask({ taskId: A, sessionId: "ses_first" })
  assert.deepEqual(await seen(), free)
  assert.deepEqual(await ready(), [B, C])

  await work.claimTask({ taskId: A, sessionId: "ses_first" })
  await work.claimTask({ taskId: B, sessionId: "ses_second", parallel: true })
  assert.deepEqual(await seen(), Array(4).fill({ effectiveStatus: "ongoing", holdReasons: [] }), "work in parallel is no hold")
})
