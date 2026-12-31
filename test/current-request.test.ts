import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { clearFocus, readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import {
  createContractPublisher,
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  runCli,
  WorkEngine,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { captureStreams } from "./cli-capture.js"
import { publishCatalog } from "./seed-focus-catalog.js"

const SESSION = "ses-current-request"
const ABILITY = "domain:general-development"
const QUESTION = /Name the one you work on next/

/** A session that reads and validates requests through the MCP server, on a machine with a catalog. */
function startSession(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-current-request-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seeded = publishCatalog(dir, [ABILITY], {})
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
  const raise = async (titles: string[], focus?: Record<string, unknown>) => {
    await engine.recordPrompt({ session: SESSION, prompt: titles.join(" and ") })
    const answer = await call("read_request", {
      ...(focus ? { focus } : {}),
      requests: titles.map((title) => ({ title, "requested-action": `Do ${title}`, "expected-result": `${title} is done` })),
    })
    return { answer, ids: (await engine.governingRecord(SESSION))!.requests.map(({ id }) => id) }
  }
  const validate = (request: string, verdict = "completed") => call("validate_request", { request, verdict, evidence: "seen" })
  return { dir, env, store, engine, call, raise, validate }
}

test("focus_work with request ids alone names the current request and keeps the abilities", async (t) => {
  const { env, call, raise } = startSession(t)
  const { ids } = await raise(["First", "Second"], { abilities: [ABILITY] })

  assert.match(await call("focus_work", { requests: [ids[1]] }), /domain:general-development/)
  assert.deepEqual(readFocus(SESSION, env)?.requests, [ids[1]])
  assert.deepEqual(readFocus(SESSION, env)?.abilities, [ABILITY])
})

test("focus_work without abilities is refused when it names no request, or when the session has no focus", async (t) => {
  const { env, call, raise } = startSession(t)
  const { ids } = await raise(["First", "Second"], { abilities: [ABILITY] })
  assert.match(await call("focus_work", {}), /The tool needs `profile`/)

  clearFocus(SESSION, env)
  assert.match(await call("focus_work", { requests: [ids[0]] }), /The tool needs `profile`/)
})

test("focus_work refuses an id that is no open request of the session, and lists the open ones", async (t) => {
  const { env, call, raise, validate } = startSession(t)
  const { ids } = await raise(["First", "Second"], { abilities: [ABILITY] })
  await validate(ids[0]!)
  const before = readFocus(SESSION, env)

  for (const wrong of ["r9", ids[0]!]) {
    const refusal = await call("focus_work", { requests: [ids[1], wrong] })
    assert.match(refusal, /^REFUSED: /)
    assert.ok(refusal.includes(`"${wrong}"`), refusal)
    assert.ok(refusal.includes(`${ids[1]} (Second)`), refusal)
  }
  assert.deepEqual(readFocus(SESSION, env), before, "a refused call changes nothing")
})

test("rattorney asks for the current request while several are open and none is named", async (t) => {
  assert.doesNotMatch((await startSession(t).raise(["Alone"], { none: true })).answer, QUESTION)

  const session = startSession(t)
  const { answer, ids } = await session.raise(["First", "Second", "Third"], { none: true })
  assert.match(answer, QUESTION)
  for (const id of ids) assert.ok(answer.includes(id), answer)

  assert.match(await session.validate(ids[0]!), QUESTION, "two are open, and the focus names both")
  await session.call("focus_work", { requests: [ids[1]] })
  assert.doesNotMatch(await session.validate(ids[1]!), QUESTION, "one is left")
})

test("no question comes while a request is current, or where nothing offers the focus", async (t) => {
  const session = startSession(t)
  const { ids } = await session.raise(["First", "Second", "Third"], { none: true })
  await session.call("focus_work", { requests: [ids[1]] })
  assert.doesNotMatch(await session.validate(ids[0]!), QUESTION)

  const { env, engine, store } = startSession(t)
  const bare = { ...env, CMONIQ_WORK_FOCUS_STATE_DIR: join(tmpdir(), "rattorney-no-catalog-here") }
  await engine.recordPrompt({ session: SESSION, prompt: "Two things" })
  const answer = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_request", arguments: { session: SESSION, requests: ["A", "B"].map((title) => ({ title, "requested-action": `Do ${title}`, "expected-result": `${title} is done` })) } } },
    { engine, store, work: new WorkEngine(store, undefined, { env: bare }), defaultSession: SESSION, env: bare, warn: () => {} },
  )
  assert.match(JSON.stringify(answer), /Request ids: /, "the reading was saved")
  assert.doesNotMatch(JSON.stringify(answer), QUESTION)
})

test("after the current request is validated, the focus moves to the rest of its message and writes stay allowed", async (t) => {
  const { dir, env, store, engine, call, raise, validate } = startSession(t)
  const earlier = await raise(["Earlier"], { none: true })
  const { ids } = await raise(["First", "Second", "Third"], { abilities: [ABILITY] })
  await call("focus_work", { requests: [ids[0]] })
  await validate(ids[0]!)

  assert.deepEqual(readFocus(SESSION, env)?.requests, [ids[1], ids[2]])
  assert.deepEqual(readFocus(SESSION, env)?.abilities, [ABILITY])
  const hook = createSessionContractTool({ engine, store, defaultCwd: dir, focusEnv: env, guardMode: () => "off", checkoutGuardMode: () => "off" })
  const write = { kind: "tool.before", ide: "opencode", sessionId: SESSION, tool: "edit_file", path: "src/a.ts" } as const
  assert.deepEqual(await hook.handle(write), [])

  await validate(ids[1]!)
  await validate(ids[2]!)
  assert.deepEqual(readFocus(SESSION, env)?.requests, [ids[1], ids[2]], "an earlier message is not the same work")
  assert.ok(!readFocus(SESSION, env)?.requests.includes(earlier.ids[0]!))
})

test("the published contract marks the current requests, and none when the focus names every open one", async (t) => {
  const { dir, env, store, engine, call, raise } = startSession(t)
  const published: { activeRequests: { meaning: string; current?: true }[] }[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (part) => (body += part))
    request.on("end", () => {
      if (request.method === "POST") published.push(JSON.parse(body).value)
      response.end("{}")
    })
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  t.after(() => server.close())
  writeFileSync(join(dir, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pid: process.pid }))
  const publisher = createContractPublisher({ engine, store, env: { ...env, RATTORNEY_CONTRACT_PUBLISH: "on", RIZZSTRUCTIONS_STATE_DIR: dir } })
  const marks = async () => {
    await publisher.publish(SESSION)
    return published.at(-1)?.activeRequests.map(({ current }) => current)
  }

  const { ids } = await raise(["First", "Second"], { none: true })
  assert.deepEqual(await marks(), [undefined, undefined])
  await call("focus_work", { requests: [ids[1]] })
  assert.deepEqual(await marks(), [undefined, true])
})

test("the command line asks for the current request and moves the focus as the MCP server does", async (t) => {
  const { env, store, engine } = startSession(t)
  const before = { ...process.env }
  Object.assign(process.env, env)
  t.after(() => {
    for (const name of Object.keys(env)) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
  })
  const run = async (...args: string[]): Promise<string> => {
    const streams = captureStreams()
    try {
      await runCli(["request", ...args, "--session", SESSION], store)
    } finally {
      streams.restore()
    }
    return streams.stdout.join("")
  }
  await engine.recordPrompt({ session: SESSION, prompt: "Three things" })
  const requests = ["A", "B", "C"].map((title) => ({ title, "requested-action": `Do ${title}`, "expected-result": `${title} is done` }))
  assert.match(await run("reading", "--json", JSON.stringify({ requests, focus: { none: true } })), QUESTION)

  const ids = (await engine.governingRecord(SESSION))!.requests.map(({ id }) => id)
  writeFocus(SESSION, { requests: [ids[0]!], abilities: [ABILITY], setAt: 1, toolCalls: 0 }, env)
  assert.match(await run("validation", "--request", ids[0]!, "--verdict", "completed", "--evidence", "seen"), QUESTION)
  assert.deepEqual(readFocus(SESSION, env)?.requests, [ids[1], ids[2]])
})

test("a batch of validations moves the focus and asks for the current request as a single one does", async (t) => {
  const { env, call, raise } = startSession(t)
  const { ids } = await raise(["First", "Second", "Third", "Fourth"], { abilities: [ABILITY] })
  await call("focus_work", { requests: [ids[0], ids[1]] })
  const validations = [ids[0], ids[1]].map((request) => ({ request, verdict: "completed", evidence: "seen" }))

  assert.match(await call("validate_request", { validations }), QUESTION)
  assert.deepEqual(readFocus(SESSION, env)?.requests, [ids[2], ids[3]])
})

test("unfocused multi-request reading omits the contradictory current-request prompt and gives an actionable focus_work call", async (t) => {
  const { raise } = startSession(t)
  const { answer } = await raise(["First", "Second"])
  assert.doesNotMatch(answer, QUESTION, "do not ask to narrow requests while focus is unset")
  assert.match(answer, /Focus reminder: optional session focus is not set/)
  assert.match(answer, new RegExp(`focus_work\\(\\{ session: "${SESSION}", abilities: \\["domain:\\.\\.\\."\\] \\}\\)`))
  assert.doesNotMatch(answer, /profile: "<profile>"/, "omit profile hint when catalog defines no focus profiles")
})

test("tools/list omits profile from focus_work and read_request.focus schemas when catalog defines no focusProfiles", async (t) => {
  const { dir, env, store, engine } = startSession(t)
  const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store, undefined, { env }), defaultSession: SESSION, env, warn: () => {} }
  type ListedTool = { name: string; description?: string; inputSchema?: { properties?: Record<string, { description?: string; properties?: Record<string, unknown> }> } }

  // Empty focusProfiles -> profile omitted from both focus_work and read_request.focus schemas, target:<name> hint present.
  const emptyRes = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  const emptyTools = (emptyRes!.result as { tools: ListedTool[] }).tools
  const focusEmpty = emptyTools.find((item) => item.name === "focus_work")
  const readEmpty = emptyTools.find((item) => item.name === "read_request")
  assert.equal(focusEmpty?.inputSchema?.properties?.profile, undefined)
  assert.ok(focusEmpty?.inputSchema?.properties?.abilities)
  assert.doesNotMatch(focusEmpty?.description ?? "", /Pass a named `profile`/)
  assert.equal(readEmpty?.inputSchema?.properties?.focus?.properties?.profile, undefined)
  assert.ok(readEmpty?.inputSchema?.properties?.focus?.properties?.abilities)
  assert.match(readEmpty?.inputSchema?.properties?.focus?.description ?? "", /target:<name>/)

  // Non-empty focusProfiles -> profile restored on both tools.
  const withProfiles = { ...env, ...publishCatalog(dir, [ABILITY], { dev: [ABILITY] }) }
  const fullRes = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { ...deps, env: withProfiles })
  const fullTools = (fullRes!.result as { tools: ListedTool[] }).tools
  assert.ok(fullTools.find((item) => item.name === "focus_work")?.inputSchema?.properties?.profile)
  assert.ok(fullTools.find((item) => item.name === "read_request")?.inputSchema?.properties?.focus?.properties?.profile)
})

/** The id with ISO punctuation in its time part, the way agents tend to write a timestamp. */
const withIsoPunctuation = (id: string): string => id.replace(/T(\d{2})-(\d{2})-(\d{2})-/, "T$1:$2:$3.")

test("focus_work reads an id with ISO punctuation, stores the real id, and logs the repair", async (t) => {
  const session = startSession(t)
  const { ids } = await session.raise(["First", "Second"], { abilities: [ABILITY] })
  const given = withIsoPunctuation(ids[1]!)
  assert.notEqual(given, ids[1])

  setLogger(createRattorneyLogger({ dir: session.dir, env: {} }))
  t.after(() => closeLogger())
  assert.match(await session.call("focus_work", { requests: [given] }), /domain:general-development/)
  assert.deepEqual(readFocus(SESSION, session.env)?.requests, [ids[1]])
  await session.call("focus_work", { requests: [ids[0]] })
  await session.validate(withIsoPunctuation(ids[0]!))
  closeLogger()

  const repairs = readdirSync(session.dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".log") && !name.endsWith("_csummary.log"))
    .flatMap((name) => readFileSync(join(session.dir, name), "utf8").split("\n"))
    .filter((line) => line.includes("rattorney.request_id.repaired"))
  assert.equal(repairs.length, 2, "one line for each repaired id, none for an exact one")
  assert.ok(repairs[0]!.includes("focus_work") && repairs[0]!.includes(given) && repairs[0]!.includes(ids[1]!), repairs[0])
  assert.ok(repairs[1]!.includes("validate_request"), repairs[1])
})

test("a repaired id is refused when it names no open request of the session", async (t) => {
  const session = startSession(t)
  const { ids } = await session.raise(["First", "Second"], { abilities: [ABILITY] })
  const before = readFocus(SESSION, session.env)
  await session.validate(ids[0]!)
  const focusAfterValidation = readFocus(SESSION, session.env)
  assert.ok(before)

  const otherTime = withIsoPunctuation(ids[1]!).replace(/^\d{4}/, "2001")
  const otherNumber = withIsoPunctuation(ids[1]!).replace(/_r\d+$/, "_r9")
  const closed = withIsoPunctuation(ids[0]!)
  for (const wrong of [otherTime, otherNumber, closed]) {
    assert.match(await session.call("focus_work", { requests: [wrong] }), /^REFUSED: /, wrong)
  }
  assert.deepEqual(readFocus(SESSION, session.env), focusAfterValidation)
})

test("entries of one batch that name the same request are one validation with all the evidence", async (t) => {
  const session = startSession(t)
  const { ids } = await session.raise(["First", "Second"], { none: true })
  const answer = await session.call("validate_request", {
    validations: [
      { request: ids[0], verdict: "completed", evidence: "unit tests pass" },
      { request: ids[1], verdict: "completed", evidence: "docs built" },
      { request: withIsoPunctuation(ids[0]!), verdict: "completed", evidence: "lint is clean" },
    ],
  })
  assert.equal(answer.match(/Validation recorded on/g)?.length, 2, answer)
  const [first, second] = (await session.engine.governingRecord(SESSION))!.requests
  assert.equal(first!.validation?.evidence, "unit tests pass\nlint is clean")
  assert.equal(second!.validation?.evidence, "docs built")
})

test("a batch that disagrees about one request is refused whole", async (t) => {
  const session = startSession(t)
  const { ids } = await session.raise(["First", "Second"], { none: true })
  const answer = await session.call("validate_request", {
    validations: [
      { request: ids[1], verdict: "completed", evidence: "docs built" },
      { request: ids[0], verdict: "completed", evidence: "unit tests pass" },
      { request: ids[0], verdict: "judgement-needed", evidence: "the look is a matter of taste" },
    ],
  })
  assert.match(answer, /^Validation rejected: .*Pass one entry for the request/)
  assert.ok((await session.engine.governingRecord(SESSION))!.requests.every(({ validation }) => !validation))
})

test("an unknown request id is refused with the tool that lists the ids", async (t) => {
  const session = startSession(t)
  await session.raise(["First"], { none: true })
  assert.match(await session.call("close_requests", { requestIds: ["r9"], kind: "accepted" }), /list_open_requests/)
})
