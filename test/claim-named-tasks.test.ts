/** Proves TST-RAT-222: a reading that names a free task claims the task for the session. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { readFocus } from "@cmoniq/cmoniq-ide-adapter"
import { deriveShortTaskId, MemoryStore, RequestContractEngine, type Store, WorkEngine } from "../src/index.js"
import { callTool } from "./mcp-tool-caller.js"
import { publishCatalog } from "./seed-focus-catalog.js"
import { runCliCapture } from "./work-cli-helpers.js"
import { storeWithTaskWrites } from "./work-helpers.js"

const TASK = "task:2026-12-30-free"
const OTHER = "task:2026-12-30-other"
const SESSION = "ses_reader"

/** The ways to record a reading; each returns the answer that the agent reads. */
const FACES: Record<string, (store: Store, reading: Record<string, unknown>) => Promise<string>> = {
  read_request: async (store, reading) => {
    const answer = await callTool(store, "read_request", { session: SESSION, ...reading })
    assert.ok(!answer.refused, answer.text)
    return answer.text
  },
  "rattorney request reading": async (store, reading) => {
    const { code, out, err } = await runCliCapture(["request", "reading", "--json", JSON.stringify(reading), "--session", SESSION], store)
    assert.equal(code, 0, out + err)
    return out
  },
}

async function seed(): Promise<{ store: MemoryStore; work: WorkEngine }> {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  for (const id of [TASK, OTHER]) {
    const created = await work.createTask({ id, title: `Change ${id}`, project: "demo" })
    assert.ok(created.ok, created.detail)
  }
  return { store, work }
}

/** A machine with a catalog of these abilities, until the test ends. */
function publishAbilities(t: TestContext, abilities: readonly string[]): void {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-claim-focus-"))
  const machine = publishCatalog(dir, abilities)
  const before = Object.keys(machine).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, machine)
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
}

/** A request, with a named task, with `null`, or without the field. */
const request = (taskId?: string | null) => ({
  "requested-action": "Build it",
  "expected-result": "It is built",
  ...(taskId === undefined ? {} : { taskId }),
})
const taskOf = async (store: Store, id: string) => (await store.getTask(id))!.value
/**
 * Who holds a task, and since when.
 *
 * A reading also links its request to the task, and a message of the holder renews the lease.
 * Neither of them is a claim.
 */
const holdOf = async (store: Store, id: string) => {
  const { status, claim, reservation } = await taskOf(store, id)
  return { status, session: claim?.sessionId, claimedAt: claim?.claimedAt, attempt: claim?.attempt, reservation }
}
/** The task of every request that the session has on record. */
const recordedTasks = async (store: Store) =>
  (await store.listAllMessages()).flatMap((message) => (message.session === SESSION ? message.requests : [])).map((entry) => entry.reading?.taskId ?? null)

for (const [face, record] of Object.entries(FACES)) {
  /** Every reading belongs to a message of the user, which the prompt hook records. */
  const read = async (store: Store, reading: Record<string, unknown>) => {
    await new RequestContractEngine(store).recordPrompt({ session: SESSION, prompt: "Do it" })
    return record(store, reading)
  }

  test(`${face} claims a free task that a request names, and says how to give it back`, async () => {
    for (const named of [TASK, deriveShortTaskId(TASK)]) {
      const { store } = await seed()
      const answer = await read(store, { requests: [request(named)] })

      const task = await taskOf(store, TASK)
      assert.equal(task.claim?.sessionId, SESSION)
      assert.equal(task.status, "ongoing")
      assert.ok(answer.includes(`Task ${named} is now claimed for this session until ${task.claim?.leaseExpiresAt}.`), answer)
      assert.ok(answer.includes(`use release_task (CLI: rattorney task release ${named})`), answer)
      assert.equal((await taskOf(store, OTHER)).status, "open")
      assert.deepEqual(await recordedTasks(store), [named])
    }
  })

  test(`${face} keeps a request whose task it cannot claim, and gives the reason`, async (t) => {
    const held: Record<string, { hold: (work: WorkEngine, store: MemoryStore) => Promise<unknown>; reason: string }> = {
      "claimed by another session": {
        hold: (work) => work.claimTask({ taskId: TASK, sessionId: "ses_other" }),
        reason: "session ses_other works on it",
      },
      "reserved for another session": {
        hold: (_work, store) => callTool(store, "get_task", { id: TASK, session: "ses_other" }),
        reason: "reserved for session ses_other until",
      },
      "beside a conflicting task": {
        hold: async (work) => {
          await work.updateTask(TASK, { conflictsWith: [OTHER] })
          await work.claimTask({ taskId: OTHER, sessionId: "ses_other" })
        },
        reason: "its status is waiting (conflicting-task)",
      },
      "in the backlog": { hold: (work) => work.updateTask(TASK, { status: "backlog" }), reason: "its status is backlog" },
      "behind an unfinished task": {
        hold: (work) => work.updateTask(TASK, { blockedBy: [OTHER] }),
        reason: "its status is waiting (predecessors)",
      },
    }
    for (const [name, { hold, reason }] of Object.entries(held)) {
      await t.test(name, async () => {
        const { store, work } = await seed()
        await hold(work, store)
        const before = await holdOf(store, TASK)

        const answer = await read(store, { requests: [request(TASK)] })

        assert.ok(answer.includes(`Task ${TASK} is not claimed for this session: `), answer)
        assert.ok(answer.includes(reason), answer)
        assert.deepEqual(await holdOf(store, TASK), before)
        assert.deepEqual(await recordedTasks(store), [TASK])
      })
    }
  })

  test(`${face} keeps the request when the store does not take the claim`, async () => {
    const { store } = await seed()
    const full = storeWithTaskWrites(store, () => Promise.reject(new Error("no space left")))
    const answer = await read(full, { requests: [request(TASK)] })
    assert.ok(answer.includes(`Task ${TASK} is not claimed for this session: `), answer)
    assert.ok(answer.includes("no space left"), answer)
    assert.deepEqual(await recordedTasks(store), [TASK])
  })

  test(`${face} claims nothing that no request names`, async () => {
    const { store, work } = await seed()
    assert.doesNotMatch(await read(store, { requests: [request(), request(null)] }), /claimed for this session/)
    assert.equal((await taskOf(store, TASK)).status, "open")

    await work.claimTask({ taskId: OTHER, sessionId: SESSION })
    const claimed = await holdOf(store, OTHER)
    assert.doesNotMatch(await read(store, { requests: [request(), request(OTHER)] }), /claimed for this session/)
    assert.deepEqual(await holdOf(store, OTHER), claimed, "a task of the session is not claimed again")
    assert.equal((await taskOf(store, TASK)).status, "open")
  })

  test(`${face} claims every named task, each of them once`, async () => {
    const { store } = await seed()
    const answer = await read(store, { requests: [request(TASK), request(OTHER), request(TASK)] })
    assert.equal(answer.split("is now claimed for this session").length - 1, 2, answer)
    for (const id of [TASK, OTHER]) assert.equal((await taskOf(store, id)).claim?.sessionId, SESSION)
  })

  test(`${face} keeps its own focus beside the claim, and the abilities that the task asks for`, async (t) => {
    publishAbilities(t, ["skill:implement-features", "skill:req-house-style"])
    const { store, work } = await seed()
    const focus = { abilities: ["skill:implement-features"] }
    await read(store, { requests: [request(TASK)], focus })
    assert.deepEqual(readFocus(SESSION, process.env)?.abilities, ["skill:implement-features"])

    const stepped = await work.createTask({
      title: "A task with a step",
      project: "demo",
      taskFocus: [{ label: "Write the rows", abilities: ["skill:req-house-style"] }],
    })
    assert.ok(stepped.value, stepped.detail)
    await read(store, { requests: [request(stepped.value.id)], focus })
    assert.deepEqual([...(readFocus(SESSION, process.env)?.abilities ?? [])].sort(), ["skill:implement-features", "skill:req-house-style"])
  })
}

test("a refused reading claims nothing", async () => {
  const { store } = await seed()
  const reading = { session: SESSION, requests: [request(TASK)] }
  // Without a message of the user there is nothing that the reading belongs to.
  const overMcp = await callTool(store, "read_request", reading)
  const overCli = await runCliCapture(["request", "reading", "--json", JSON.stringify(reading), "--session", SESSION], store)
  assert.ok(overMcp.refused, overMcp.text)
  assert.notEqual(overCli.code, 0, overCli.out)
  assert.equal((await taskOf(store, TASK)).claim, undefined)
})
