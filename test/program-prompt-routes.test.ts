/**
 * Proves that a prompt of origin program is recorded exactly once on the registry route
 * (`ide-adapter` driving `createDefaultSessionContractTool` + `createDefaultReadBudgetTool`),
 * and that the prompt leaves the governance, remaining reads, and prior-turn reply capture
 * as they were (SRQ-RAT-177, SRQ-RAT-140).
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { createOpenCodeAdapter, createOpenCodeToolHost, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { resolveDefaultStore } from "../src/store/default-store.js"
import type { MessageRecord } from "../src/core/model.js"
import { readLimitOf } from "../src/adapters/read-budget.js"
import { createDefaultReadBudgetTool, createDefaultSessionContractTool } from "../src/index.js"
import { loadCharter } from "../src/charter/manager.js"

/** The request that the reading of a session carries. */
const REQUEST = { "requested-action": "fix the bug", "expected-result": "the bug is gone" }

/** The answer of the assistant that the session of the test holds. */
const ANSWER = "the answer of the previous turn"

/** One route that carries a prompt of OpenCode to rattorney. */
interface Route {
  /** The file the route reads and writes - inside the checkout of the session. */
  readonly file: string
  /** Send a prompt of the given origin to the route. */
  prompt(origin: "user" | "program", text: string): Promise<void>
  /** Do a read; the answer says whether the read was refused. */
  read(): Promise<boolean>
  /** Do a write; the answer says whether the write was refused. */
  write(): Promise<boolean>
  /** The messages of the session, in the order they were recorded. */
  messages(): Promise<MessageRecord[]>
  /** The governing message of the session. */
  governing(): Promise<MessageRecord | undefined>
  /** Record the reading of the governing message: the session is authorized then. */
  authorize(): Promise<void>
  /** Set the assistant reply held by the session host. */
  answer(): void
}

/**
 * The machine a route runs in: its own configuration, its own store, its own state.
 *
 * The charter of the sandbox is the shipped one, so the limit of the reads is the limit of
 * the default charter and not a number of the test.
 */
function sandbox(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), "rattorney-program-route-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const previous = { ...process.env }
  Object.assign(process.env, {
    RATTORNEY_CONFIG_DIR: join(home, "config"),
    RATTORNEY_STORE_BACKEND: "local",
    RATTORNEY_SQLITE_PATH: join(home, "store.sqlite"),
    RATTORNEY_READ_BUDGET_DIR: join(home, "read-budget"),
    RATTORNEY_REQUIREMENT_SEARCH_DIR: join(home, "requirement-search"),
    RIZZSTRUCTIONS_STATE_DIR: join(home, "rizzstructions"),
  })
  t.after(() => {
    process.env = previous
  })
  return home
}

/**
 * The route of OpenCode today: the program of the ide adapter drives the two tools that
 * the installed registry names.
 */
async function registryRoute(t: TestContext, session: string): Promise<Route> {
  const home = sandbox(t)
  const work = join(home, "work")
  mkdirSync(work, { recursive: true })
  const sessionMessages: Record<string, unknown[]> = {}
  const contract = createDefaultSessionContractTool()
  contract.attach?.(
    createOpenCodeToolHost(
      { session: { context: async ({ sessionID }) => sessionMessages[sessionID] ?? [] } },
      work,
    ),
  )
  const budget = createDefaultReadBudgetTool()
  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: work },
  )
  const store = resolveDefaultStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const file = join(work, "notes.txt")

  /** A refusal stops the tool call: the route answers with an error. */
  const refused = async (tool: string): Promise<boolean> => {
    try {
      await runHook({
        adapter,
        tools: [contract, budget],
        payload: {
          kind: "tool.before",
          payload: { sessionID: session, tool, input: { filePath: file } },
        },
      })
      return false
    } catch {
      return true
    }
  }

  return {
    file,
    async prompt(origin, text) {
      await runHook({
        adapter,
        tools: [contract, budget],
        payload: {
          kind: "prompt",
          payload: { sessionID: session, prompt: { text }, metadata: { origin } },
        },
      })
    },
    read: () => refused("read"),
    write: () => refused("write"),
    messages: () => store.listMessagesBySession(session),
    governing: () => engine.governingRecord(session),
    async authorize() {
      const read = await engine.recordReading({ session, requests: [REQUEST] })
      assert.equal(read.ok, true, read.message)
    },
    answer() {
      sessionMessages[session] = [{ type: "assistant", text: ANSWER }]
    },
  }
}

/** The messages of the session that a program sent. */
async function programRecords(route: Route): Promise<MessageRecord[]> {
  return (await route.messages()).filter((message) => message.origin === "program")
}

test("the registry route records the prompt of a program once and leaves the blocked session as it was", async (t) => {
  const session = "ses_registry_blocked"
  const route = await registryRoute(t, session)
  const limit = readLimitOf(loadCharter())

  await route.prompt("user", "fix the bug")

  // The session is blocked: the gate refuses the write and the reads run out.
  assert.equal(await route.write(), true, "the write before the reading is refused")
  for (let read = 1; read <= limit; read++) {
    assert.equal(await route.read(), false, `the read ${read} of ${limit} is allowed`)
  }
  assert.equal(await route.read(), true, "the read past the limit is refused")

  const governing = await route.governing()
  assert.ok(governing, "the message of Simon governs the session")
  const before = structuredClone(governing)

  await route.prompt("program", "wake up")

  const records = await programRecords(route)
  assert.equal(records.length, 1, "the message of the program prompt is on record exactly once")
  assert.equal(records[0].prompt, "wake up")
  assert.deepEqual(await route.governing(), before, "the governing message stays as it was")
  assert.equal(await route.write(), true, "the gate still refuses the write")
  assert.equal(await route.read(), true, "the reads that are left stay as they were")
})

test("the registry route records the prompt of a program once and leaves the authorized session as it was", async (t) => {
  const session = "ses_registry_authorized"
  const route = await registryRoute(t, session)

  await route.prompt("user", "fix the bug")
  await route.authorize()

  assert.equal(await route.write(), false, "the reading opens the gate")
  assert.equal(await route.read(), false, "the reads are free while the reading is on record")

  const governing = await route.governing()
  assert.ok(governing, "the message of Simon governs the session")
  const before = structuredClone(governing)

  await route.prompt("program", "wake up")

  const records = await programRecords(route)
  assert.equal(records.length, 1, "the message of the program prompt is on record exactly once")
  assert.deepEqual(await route.governing(), before, "the governing message stays as it was")
  assert.equal(await route.write(), false, "the gate stays open")
  assert.equal(await route.read(), false, "the reads stay free")
})

test("the registry route captures the reply of the previous turn on a prompt of Simon, not on a prompt of a program", async (t) => {
  const session = "ses_registry_reply"
  const route = await registryRoute(t, session)

  await route.prompt("user", "fix the bug")
  route.answer()

  await route.prompt("program", "wake up")
  const afterProgram = await route.messages()
  assert.equal(
    afterProgram.find((message) => message.prompt === "fix the bug")?.response,
    undefined,
    "a prompt of a program captures no reply",
  )

  await route.prompt("user", "and the test")
  const afterUser = await route.messages()
  assert.equal(
    afterUser.find((message) => message.prompt === "fix the bug")?.response,
    ANSWER,
    "a prompt of Simon captures the reply of the previous turn",
  )
})
