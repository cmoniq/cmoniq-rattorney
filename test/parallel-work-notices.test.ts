/** Proves TST-RAT-225: both sessions learn that they work on conflicting tasks, and who merges. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { MemoryStore, RequestContractEngine, WorkEngine } from "../src/index.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { callTool } from "./mcp-tool-caller.js"
import { emptyFocusMachine } from "./seed-focus-catalog.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { storeWith } from "./work-helpers.js"

type HookDeps = Parameters<typeof createSessionContractTool>[0]

const A = "task:2026-12-30-parser"
const B = "task:2026-12-30-reader"
const FIRST = "ses_first"
const SECOND = "ses_second"
const MERGE_RULE =
  "The session that lands second merges. When a worker ends one of the two tasks with a pull request, the session of the other task merges."

/** Session FIRST works on task A, which conflicts with the open task B. */
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-parallel-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...process.env, ...emptyFocusMachine(dir), RATTORNEY_CONTRACT_PUBLISH: "off" }
  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })
  const engine = new RequestContractEngine(store, work)
  for (const id of [A, B]) await work.createTask({ id, title: `Change ${id}`, project: "demo" })
  await work.updateTask(B, { conflictsWith: [A] })
  await work.claimTask({ taskId: A, sessionId: FIRST })
  /** A hook as one process of the IDE runs it: nothing but the files of the machine is shared. */
  const hook = (replaced: Partial<HookDeps>) =>
    createSessionContractTool({
      engine,
      store,
      defaultCwd: dir,
      focusEnv: env,
      warningStateDir: join(dir, "warnings"),
      guardMode: () => "off",
      checkoutGuardMode: () => "off",
      ...replaced,
    })
  const said = (actions: readonly { kind: string; text?: string }[]) =>
    actions.flatMap((action) => (action.kind === "say" && action.text?.includes("arallel work") ? [action.text] : []))
  const prompt = async (session: string, replaced: Partial<HookDeps> = {}) =>
    said((await hook(replaced).handle({ kind: "prompt", ide: "claude-code", sessionId: session, prompt: "go on", origin: "user", marks: [], ideDetails: {}, sources: {} })) as never)
  const change = async (session: string, replaced: Partial<HookDeps> = {}) =>
    (await hook(replaced).handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "edit", path: join(dir, "src/app.ts") })) as Array<{ kind: string; text?: string }>
  const read = (session: string) =>
    engine.recordReading({ session, requests: [{ "requested-action": "Go on", "expected-result": "It is done" }] })
  return { store, work, prompt, change, said, read }
}

const claimBeside = (store: MemoryStore) => callTool(store, "claim_task", { id: B, session: SECOND, parallel: true })

function assertNotice(notice: string | undefined, other: { task: string; session: string }): void {
  assert.ok(notice, "there is a notice")
  for (const part of [other.task, other.session, MERGE_RULE]) assert.ok(notice.includes(part), notice)
}

test("the claiming session gets the notice in the answer to its claim", async (t) => {
  await t.test("over MCP", async (t) => {
    const { store } = await setup(t)
    assertNotice(parseMarkedJson((await claimBeside(store)).text).parallelNotice, { task: A, session: FIRST })
  })
  await t.test("on the command line", async (t) => {
    const { store } = await setup(t)
    const claimed = await runCliCapture(["task", "claim", B, "--session", SECOND, "--parallel"], store)
    assertNotice(parseMarkedJson(claimed.out).parallelNotice, { task: A, session: FIRST })
  })
})

test("the other session gets the notice at its next prompt, once", async (t) => {
  const { store, prompt, change, said, read } = await setup(t)
  assert.deepEqual(await prompt(FIRST), [], "nobody works beside it yet")
  await claimBeside(store)

  const notices = await prompt(FIRST)
  assert.equal(notices.length, 1)
  assertNotice(notices[0], { task: B, session: SECOND })

  await read(FIRST)
  assert.deepEqual(said(await change(FIRST)), [], "another process does not repeat it")
  assert.deepEqual(await prompt(FIRST), [])
})

test("the other session gets the notice at its next file change, once", async (t) => {
  const { store, prompt, change, said, read } = await setup(t)
  await prompt(FIRST)
  await read(FIRST)
  await claimBeside(store)

  const actions = await change(FIRST)
  assert.deepEqual(actions.filter((action) => action.kind === "refuse"), [])
  assertNotice(said(actions)[0], { task: B, session: SECOND })
  assert.deepEqual(await change(FIRST), [])
})

test("a refused file change does not use up the notice", async (t) => {
  const { store, prompt, change, said, read } = await setup(t)
  await prompt(FIRST)
  await claimBeside(store)

  const refused = await change(FIRST)
  assert.deepEqual(refused.map((action) => action.kind), ["refuse"], "the prompt has no reading yet")

  await read(FIRST)
  assertNotice(said(await change(FIRST))[0], { task: B, session: SECOND })
})

test("a store that does not answer costs only the notice, and the next step brings it", async (t) => {
  const { store, prompt, change, read } = await setup(t)
  await prompt(FIRST)
  await read(FIRST)
  await claimBeside(store)
  const failures: string[] = []
  let published = 0
  const silent: Partial<HookDeps> = {
    store: storeWith(store, { listTasks: () => Promise.reject(new Error("no answer")) }),
    onFailOpen: (where) => void failures.push(where),
    publishContract: async () => void (published += 1),
  }

  assert.deepEqual(await change(FIRST, silent), [], "the file change goes on")
  assert.ok(failures.includes("parallel-work"), `the failure is reported: ${failures.join(", ")}`)
  assert.deepEqual(await prompt(FIRST, silent), [])
  assert.equal(published, 1, "the contract is published all the same")

  assertNotice((await prompt(FIRST))[0], { task: B, session: SECOND })
})

test("every new claim beside the task is told, also of the same session", async (t) => {
  const { store, work, prompt } = await setup(t)
  await claimBeside(store)
  assert.equal((await prompt(FIRST)).length, 1)

  await claimBeside(store)
  assert.deepEqual(await prompt(FIRST), [], "a renewed lease is no new claim")

  await work.releaseTask({ taskId: B, sessionId: SECOND })
  assert.deepEqual(await prompt(FIRST), [], "nobody works beside it any more")
  await claimBeside(store)
  assert.equal((await prompt(FIRST)).length, 1)
})

test("nobody gets a notice without work in parallel", async (t) => {
  const { store, work, prompt } = await setup(t)
  await work.releaseTask({ taskId: A, sessionId: FIRST })
  const claimed = parseMarkedJson((await claimBeside(store)).text)
  assert.equal(claimed.status, "ongoing")
  assert.equal(claimed.parallelNotice, undefined, "parallel: true alone is no work in parallel")
  assert.deepEqual(await prompt(FIRST), [])
  assert.deepEqual(await prompt(SECOND), [])
})

test("a renewed lease keeps the notice for the other session", async (t) => {
  const { store, work, prompt } = await setup(t)
  await claimBeside(store)
  assert.ok((await work.claimTask({ taskId: B, sessionId: SECOND })).ok)
  assertNotice((await prompt(FIRST))[0], { task: B, session: SECOND })
})

test("a session that works on both tasks reads the notice only in the answer to its claim", async (t) => {
  const { store, prompt } = await setup(t)
  const claimed = await callTool(store, "claim_task", { id: B, session: FIRST, parallel: true })
  assertNotice(parseMarkedJson(claimed.text).parallelNotice, { task: A, session: FIRST })
  assert.deepEqual(await prompt(FIRST), [])
})

test("the claiming session does not get its own claim as a notice", async (t) => {
  const { store, prompt } = await setup(t)
  await claimBeside(store)
  assert.deepEqual(await prompt(SECOND), [])
})
