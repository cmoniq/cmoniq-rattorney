import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { clearFocus, readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  runCli,
  WorkEngine,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { writeTaskFocusLock } from "../src/core/task-focus.js"
import { captureStreams } from "./cli-capture.js"
import { emptyFocusMachine, publishCatalog } from "./seed-focus-catalog.js"

const SESSION = "ses-carry-focus"
const BROAD = ["target:my-workspace", "domain:testing-and-reliability"]
const NARROW = ["skill:repro-first-bugfix", "use:cloudflare", "reminder:simplicity-first"]
const STAYS = "The focus stays: target:my-workspace, domain:testing-and-reliability. If this is other work, call focus_work."
const REMINDER = /Focus reminder:/

const requestOf = (title: string) => ({ title, "requested-action": `Do ${title}`, "expected-result": `${title} is done` })

function startSession(t: TestContext, options: { readonly catalog?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-carry-focus-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seeded = options.catalog === false ? emptyFocusMachine(dir) : publishCatalog(dir, [...BROAD, ...NARROW], {})
  const env: NodeJS.ProcessEnv = { ...process.env, ...seeded, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store, undefined, { env }), defaultSession: SESSION, env, warn: () => {} }
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const answer = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { session: SESSION, ...args } } },
      deps,
    )
    return (answer?.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ?? ""
  }
  /** Send a message and read it as one request; `more` adds to the reading. */
  const raise = async (title: string, more: Record<string, unknown> = {}) => {
    await engine.recordPrompt({ session: SESSION, prompt: title })
    const answer = await call("read_request", { requests: [requestOf(title)], ...more })
    return { answer, ids: (await engine.governingRecord(SESSION))!.requests.map(({ id }) => id) }
  }
  const validate = (request: string, verdict = "completed") => call("validate_request", { request, verdict, evidence: "seen" })
  const editIsAllowed = async (): Promise<boolean> => {
    const hook = createSessionContractTool({ engine, store, defaultCwd: dir, focusEnv: env, guardMode: () => "off", checkoutGuardMode: () => "off" })
    const outcome = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: SESSION, tool: "edit_file", path: "src/app.ts" })
    return outcome.length === 0
  }
  return { env, store, engine, raise, validate, editIsAllowed }
}

test("a reading without a focus keeps the handbooks and domains of a closed request, drops the rest, and allows the next edit", async (t) => {
  const { env, raise, validate, editIsAllowed } = startSession(t)
  const first = await raise("First", { focus: { abilities: [...BROAD, ...NARROW] } })
  await validate(first.ids[0]!)

  const second = await raise("Second")
  assert.ok(second.answer.includes(STAYS), second.answer)
  assert.doesNotMatch(second.answer, REMINDER)
  assert.deepEqual(readFocus(SESSION, env)?.abilities, BROAD)
  assert.deepEqual(readFocus(SESSION, env)?.requests, second.ids)
  assert.equal(await editIsAllowed(), true)
})

test("every opened request is bound, and rattorney still asks for the current one", async (t) => {
  const { env, raise, validate } = startSession(t)
  const first = await raise("First", { focus: { abilities: BROAD } })
  await validate(first.ids[0]!)

  const { answer, ids } = await raise("Two more", { requests: [requestOf("Second"), requestOf("Third")] })
  assert.equal(ids.length, 2)
  assert.deepEqual(readFocus(SESSION, env)?.requests, ids)
  assert.ok(answer.includes(STAYS))
  assert.match(answer, /Name the one you work on next/)
})

test("a focus of the reading wins, and nothing is said about the earlier one", async (t) => {
  const { env, raise, validate } = startSession(t)
  const first = await raise("First", { focus: { abilities: BROAD } })
  await validate(first.ids[0]!)

  const { answer } = await raise("Second", { focus: { none: true } })
  assert.deepEqual(readFocus(SESSION, env)?.abilities, [])
  assert.doesNotMatch(answer, /The focus stays/)
})

test("nothing is carried over while a request of the focus waits for a judgement and so stays open", async (t) => {
  const { env, raise, validate } = startSession(t)
  const first = await raise("First", { focus: { abilities: BROAD } })
  await validate(first.ids[0]!, "judgement-needed")

  const { answer } = await raise("Second")
  assert.deepEqual(readFocus(SESSION, env)?.requests, first.ids)
  assert.doesNotMatch(answer, /The focus stays/)
})

test("without a handbook or a domain to carry, the reminder and one-time write advisory stay", async (t) => {
  for (const focus of [{ none: true }, { abilities: NARROW }]) {
    const { env, store, engine, raise, validate } = startSession(t)
    const first = await raise("First", { focus })
    await validate(first.ids[0]!)

    const { answer } = await raise("Second")
    assert.match(answer, REMINDER)
    assert.doesNotMatch(answer, /The focus stays/)

    const hook = createSessionContractTool({ engine, store, defaultCwd: process.cwd(), focusEnv: env, guardMode: () => "off", checkoutGuardMode: () => "off" })
    const outcome = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: SESSION, tool: "edit_file", path: "src/app.ts" })
    assert.equal(outcome.length, 1)
    assert.equal(outcome[0]?.kind, "say")
    if (outcome[0]?.kind === "say") assert.match(outcome[0].text, /Focus advisory:/)
  }
})

test("without any focus, under a task-focus lock, or without a catalog, the reading leaves the focus alone", async (t) => {
  const none = startSession(t)
  assert.match((await none.raise("First")).answer, REMINDER)
  assert.equal(readFocus(SESSION, none.env), undefined)

  const locked = startSession(t)
  const first = await locked.raise("First", { focus: { abilities: [...BROAD, ...NARROW] } })
  await locked.validate(first.ids[0]!)
  writeTaskFocusLock(SESSION, { taskId: "task:1", stepIndex: 1, stepLabel: "Audit", requiredAbilities: BROAD } as never, locked.env)
  assert.doesNotMatch((await locked.raise("Second")).answer, /The focus stays/)
  assert.deepEqual(readFocus(SESSION, locked.env)?.abilities, [...BROAD, ...NARROW])

  const bare = startSession(t, { catalog: false })
  writeFocus(SESSION, { requests: ["gone"], abilities: BROAD, setAt: 1, toolCalls: 0 }, bare.env)
  assert.doesNotMatch((await bare.raise("First")).answer, /The focus stays|Focus reminder/)
  assert.deepEqual(readFocus(SESSION, bare.env)?.requests, ["gone"])
  clearFocus(SESSION, bare.env)
})

test("the command line carries the focus over as the MCP server does", async (t) => {
  const { env, store, engine, raise, validate } = startSession(t)
  const before = { ...process.env }
  Object.assign(process.env, env)
  t.after(() => {
    for (const name of Object.keys(env)) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
  })
  const first = await raise("First", { focus: { abilities: [...BROAD, ...NARROW] } })
  await validate(first.ids[0]!)
  await engine.recordPrompt({ session: SESSION, prompt: "Second" })

  const streams = captureStreams()
  try {
    await runCli(["request", "reading", "--json", JSON.stringify({ requests: [requestOf("Second")] }), "--session", SESSION], store)
  } finally {
    streams.restore()
  }
  const output = streams.stdout.join("")
  assert.ok(output.includes(STAYS), output)
  assert.deepEqual(readFocus(SESSION, env)?.abilities, BROAD)
})
