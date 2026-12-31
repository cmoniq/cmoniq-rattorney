import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildContractState, createContractPublisher, createSessionContractTool, handleRattorneyMcpRequest, MemoryStore, type RattorneyMcpDeps, RequestContractEngine, runCli, startRattorneyHttpServer, type Store, WorkEngine } from "../src/index.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"
import { writeAbilityCatalog, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { emptyFocusMachine, publishCatalog } from "./seed-focus-catalog.js"
import { isRizzstructionsActive, standaloneContractCueText } from "../src/adapters/contract-publisher.js"

// --- contract-publisher.test.ts ---
{
/**
 * The contract state of a session travels to the rizzstructions service.
 *
 * The service is the one that knows what is due for a session; rattorney tells it what the
 * session is. Every entry point of rattorney publishes: the CLI, the MCP server and the HTTP
 * service in front of it. A store that cannot be read is published as the failure of the
 * namespace, and the offline mode of a store is a state of the contract and not a failure.
 */

const SESSION = "ses_contract_test"

/** A state directory of its own, with the address file of the service in it. */
function makeStateDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-contract-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The environment of the test, with the service of the test in it. */
function withServiceEnv(t: { after: (fn: () => void) => void }, stateDir: string): void {
  const before = process.env.RIZZSTRUCTIONS_STATE_DIR
  process.env.RIZZSTRUCTIONS_STATE_DIR = stateDir
  t.after(() => {
    if (before === undefined) delete process.env.RIZZSTRUCTIONS_STATE_DIR
    else process.env.RIZZSTRUCTIONS_STATE_DIR = before
  })
}

test("the publisher sends the contract state of a session to the service", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: SESSION, prompt: "write the thing" })
  await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "write the thing", "expected-result": "the thing is written" }],
  })

  const publisher = createContractPublisher({ engine, store, env: serviceEnv(stateDir) })
  await publisher.publish(SESSION)

  assert.equal(service.publications.length, 1, "the state was published once")
  const publication = service.publications[0]!
  assert.equal(publication.namespace, "contract", "the state travels in the contract namespace")
  assert.equal(publication.program, "opencode")
  assert.equal(publication.session, SESSION)

  const value = publication.value
  assert.equal(value.phase, "working")
  assert.equal(value.isChatOnly, false)
  const requests = value.requests as Array<Record<string, unknown>>
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.meaning, "write the thing")
  assert.equal(requests[0]!.outcome, "in progress")
  assert.deepEqual(requests[0]!.thread, [])
  assert.deepEqual(value.paths, [])
  assert.deepEqual(value.settled, [])
  assert.equal(value.offline, undefined, "an online store is no state of its own")
})

test("a store that cannot be read is published as the failure of the namespace", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  const brokenStore = {
    listMessagesBySession: async () => {
      throw new Error("the remote server is unreachable")
    },
  } as unknown as Store

  const publisher = createContractPublisher({
    engine: new RequestContractEngine(brokenStore),
    store: brokenStore,
    env: serviceEnv(stateDir),
  })
  await publisher.publish(SESSION)

  assert.equal(service.publications.length, 1)
  const value = service.publications[0]!.value
  assert.match(String(value.error), /the remote server is unreachable/, "the failure is the state of the namespace")
  assert.equal(value.phase, undefined, "a failed namespace carries no state of its own")
})

test("the offline mode of the store is a state of the contract and not a failure", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: SESSION, prompt: "write the thing" })
  await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "write the thing", "expected-result": "the thing is written" }],
  })

  // A store that answers from its cache says so itself.
  const offlineStore = { degraded: true } as unknown as Store
  const publisher = createContractPublisher({ engine, store: offlineStore, env: serviceEnv(stateDir) })
  await publisher.publish(SESSION)

  assert.equal(service.publications.length, 1)
  const value = service.publications[0]!.value
  assert.equal(value.offline, true, "the offline mode travels as a state of the contract")
  assert.equal(value.error, undefined, "the offline mode is not a failure")
  assert.equal(value.phase, "working", "the state of the session travels with it")
})

test("the CLI publishes the state of the session after every change", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  withServiceEnv(t, stateDir)
  const store = new MemoryStore()

  const prompt = await runCli(["request", "prompt", "--session", SESSION, "--text", "write the thing"], store)
  assert.equal(prompt, 0)
  assert.equal(service.publications.length, 1, "the prompt published the state")

  const reading = await runCli(
    [
      "request",
      "reading",
      "--session",
      SESSION,
      "--json",
      JSON.stringify({ requests: [{ "requested-action": "write the thing", "expected-result": "it is written" }] }),
    ],
    store,
  )
  assert.equal(reading, 0)
  assert.equal(service.publications.length, 2, "the reading published the state")

  const value = service.publications[1]!.value
  const requests = value.requests as Array<Record<string, unknown>>
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.meaning, "write the thing")
})

test("the MCP server publishes the state of the session after a mutating tool", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  withServiceEnv(t, stateDir)
  const store = new MemoryStore()
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    defaultSession: SESSION,
  }

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session: SESSION,
          prompt: "write the thing",
          requests: [{ "requested-action": "write the thing", "expected-result": "it is written" }],
        },
      },
    },
    deps,
  )
  assert.ok(res, "the tool answered")
  assert.equal(service.publications.length, 1, "the tool published the state")
  assert.equal(service.publications[0]!.session, SESSION)
  assert.equal(service.publications[0]!.namespace, "contract")
})

test("the HTTP service publishes the state of the session", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  withServiceEnv(t, stateDir)
  const store = new MemoryStore()
  const server = await startRattorneyHttpServer({
    store,
    token: "contract-test-token",
    host: "127.0.0.1",
    port: 0,
    defaultSession: SESSION,
  })
  t.after(() => server.close())

  const response = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer contract-test-token" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session: SESSION,
          prompt: "write the thing",
          requests: [{ "requested-action": "write the thing", "expected-result": "it is written" }],
        },
      },
    }),
  })
  assert.equal(response.status, 200)
  assert.equal(service.publications.length, 1, "the service published the state")
  assert.equal(service.publications[0]!.session, SESSION)
})

test("the switch keeps the publication silent", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: SESSION, prompt: "write the thing" })

  const publisher = createContractPublisher({
    engine,
    store,
    env: { ...serviceEnv(stateDir), RATTORNEY_CONTRACT_PUBLISH: "off" },
  })
  await publisher.publish(SESSION)

  assert.equal(service.publications.length, 0, "the publisher stays silent")
})

test("buildContractState surfaces higherGoal, ambiguity, and non-neutral mood/selfDisclosure while omitting filler", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_four_ears", prompt: "Fix the flaky gate now!" })
  const savedFourEars = await engine.recordReading({
    session: "ses_four_ears",
    facts: "The gate flaked again.",
    "self-disclosure": "the developer is frustrated by repeated false blocks.",
    mood: [{ target: "gate", sentiment: "frustrated" }],
    requests: [
      {
        "requested-action": "fix the flaky gate",
        "expected-result": "gate passes deterministically",
        "higher-goal": "restore trust in pre-commit automation",
        ambiguity: { text: "keep retry count at 3 or remove retries", verdict: "unimportant" },
      },
    ],
  })
  assert.equal(savedFourEars.ok, true)
  // Simulate a legacy stored record that also carried a neutral filler mood entry.
  const storedFourEars = await store.getMessage(savedFourEars.record!.id)
  await store.putMessage({
    ...storedFourEars!.value,
    message: {
      ...storedFourEars!.value.message,
      mood: [
        { target: "session", sentiment: "neutral" },
        { target: "gate", sentiment: "frustrated" },
      ],
    },
  })

  const records = await engine.viewSession("ses_four_ears")
  const snap = await buildContractState({ engine, records, current: records[0]! })
  assert.deepEqual(snap.message, {
    selfDisclosure: "the developer is frustrated by repeated false blocks.",
    mood: [{ target: "gate", sentiment: "frustrated" }],
  })
  assert.equal(snap.requests[0]!.higherGoal, "restore trust in pre-commit automation")
  assert.deepEqual(snap.requests[0]!.ambiguity, {
    text: "keep retry count at 3 or remove retries",
    verdict: "unimportant",
  })
  assert.equal(snap.activeRequests[0]!.higherGoal, "restore trust in pre-commit automation")
  assert.deepEqual(snap.activeRequests[0]!.ambiguity, {
    text: "keep retry count at 3 or remove retries",
    verdict: "unimportant",
  })

  // Legacy neutral-only filler stored before input refusal is suppressed from snap.message.
  const fillerPrompt = await engine.recordPrompt({ session: "ses_filler", prompt: "List files." })
  const fillerRead = await engine.recordReading({
    session: "ses_filler",
    requests: [{ "requested-action": "list files", "expected-result": "files listed" }],
  })
  assert.equal(fillerRead.ok, true)
  const storedFiller = await store.getMessage(fillerPrompt.id)
  await store.putMessage({
    ...storedFiller!.value,
    message: {
      facts: "Working directory holds project sources.",
      "self-disclosure": "None.",
      mood: [{ target: "request", sentiment: "neutral" }],
    },
  })
  const fillerRecords = await engine.viewSession("ses_filler")
  const fillerSnap = await buildContractState({ engine, records: fillerRecords, current: fillerRecords[0]! })
  assert.equal(fillerSnap.message, undefined)
})
}

// --- overhead-reductions.test.ts ---
{
function parseAckJson(text: string): Record<string, unknown> {
  const lines = text.trim().split("\n")
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>
}

function makeDeps(overrides: Partial<RattorneyMcpDeps> = {}): RattorneyMcpDeps {
  const store = new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_overhead",
    warn: () => {},
    ...overrides,
  }
}

test("standalone UserPromptSubmit cue fires only on user prompts when rizzstructions is absent", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rat-rizz-state-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  // The session works in a directory that is not a repository: the tool also advises about the
  // drift of the branch against its base, and that advice depends on the state of the checkout
  // the test runs in. A scratch directory keeps the cue the only thing the tool says.
  const workDir = mkdtempSync(join(tmpdir(), "rat-rizz-cwd-"))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const env = { RIZZSTRUCTIONS_STATE_DIR: stateDir }

  assert.equal(isRizzstructionsActive(env), false)

  // Live service.json PID marks rizzstructions active (unless explicitly silenced).
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:9999", pid: process.pid }))
  assert.equal(isRizzstructionsActive(env), true)
  assert.equal(isRizzstructionsActive({ ...env, RATTORNEY_CONTRACT_PUBLISH: "off" }), false)

  // Dead PID is treated as absent.
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:9999", pid: 99999999 }))
  assert.equal(isRizzstructionsActive(env), false)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const standalone = createSessionContractTool({
    engine,
    store,
    defaultCwd: workDir,
    standaloneContractCue: () => !isRizzstructionsActive(env),
  })

  const userActions = await standalone.handle({
    kind: "prompt",
    ide: "claude-code",
    sessionId: "ses_cue_1",
    prompt: "add feature",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.deepEqual(userActions, [{ kind: "say", text: standaloneContractCueText("ses_cue_1") }])
  assert.match(standaloneContractCueText("ses_cue_1"), /read_request/)
  assert.match(standaloneContractCueText("ses_cue_1"), /validate_request/)
  assert.match(standaloneContractCueText("ses_cue_1"), /omit prompt/i)
  assert.match(standaloneContractCueText("ses_cue_1"), /validations\[\]/i)
  assert.match(standaloneContractCueText("ses_cue_1"), /omit expected-result/i)

  // Program prompts never emit the standalone cue.
  const progActions = await standalone.handle({
    kind: "prompt",
    ide: "claude-code",
    sessionId: "ses_cue_1",
    prompt: "<task-notification>done</task-notification>",
    origin: "program",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.deepEqual(progActions, [])

  // With rizzstructions active, no duplicate cue is emitted.
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:9999", pid: process.pid }))
  const quietActions = await standalone.handle({
    kind: "prompt",
    ide: "claude-code",
    sessionId: "ses_cue_2",
    prompt: "add another feature",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.deepEqual(quietActions, [])
})

test("MCP tools/list hides create_session_worktree and focus_work when unavailable and shows them when enabled", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-mcp-filter-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const emptyRepo = join(scratch, "plain-repo")
  const worktreeRepo = join(scratch, "wt-repo")
  const catalogDir = join(scratch, "focus-state")
  mkdirSync(emptyRepo, { recursive: true })
  mkdirSync(join(worktreeRepo, ".rattorney"), { recursive: true })
  writeFileSync(join(worktreeRepo, ".rattorney", "worktree.json"), "{}\n", "utf8")

  const envWithoutCatalog = { ...emptyFocusMachine(catalogDir) }

  // Default standalone repo without worktrees feature, worktree.json, or ability catalog: both hidden.
  const plainList = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    makeDeps({ repoRoot: emptyRepo, env: envWithoutCatalog }),
  )
  const plainNames = (plainList?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)
  assert.equal(plainNames.includes("create_session_worktree"), false)
  assert.equal(plainNames.includes("focus_work"), false)
  assert.equal(plainNames.includes("read_request"), true)

  // Repo declaring .rattorney/worktree.json exposes create_session_worktree even with global worktrees=false.
  const wtList = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    makeDeps({ repoRoot: worktreeRepo, env: envWithoutCatalog }),
  )
  const wtNames = (wtList?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)
  assert.equal(wtNames.includes("create_session_worktree"), true)
  assert.equal(wtNames.includes("focus_work"), false)

  // Global worktrees=true plus ability catalog exposes both tools.
  const envWithCatalog = { ...publishCatalog(catalogDir, ["domain:general-development"]) }
  const fullList = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    makeDeps({ repoRoot: emptyRepo, features: { worktrees: true }, env: envWithCatalog }),
  )
  const fullNames = (fullList?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)
  assert.equal(fullNames.includes("create_session_worktree"), true)
  assert.equal(fullNames.includes("focus_work"), true)
})

test("validate_request supports batch validations[] in one call while keeping single-item calls compatible", async () => {
  const deps = makeDeps()
  await deps.engine.recordPrompt({ session: "ses_overhead", prompt: "implement A, B, and C" })

  const readRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session: "ses_overhead",
          requests: [
            { "requested-action": "Do A", "expected-result": "A passes" },
            { "requested-action": "Do B", "expected-result": "B passes" },
            { "requested-action": "Do C", "expected-result": "C passes" },
          ],
        },
      },
    },
    deps,
  )
  const readText = (readRes?.result as { content: Array<{ text: string }> }).content[0].text
  const readPayload = parseAckJson(readText) as { requests: Array<{ id: string }> }
  const [r1, r2, r3] = readPayload.requests.map((r) => r.id)

  // Refuses mixing top-level verdict with validations[] and empty batches.
  const mixedRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: { session: "ses_overhead", verdict: "completed", validations: [{ request: r1, verdict: "completed" }] },
      },
    },
    deps,
  )
  assert.match((mixedRes?.result as { content: Array<{ text: string }> }).content[0].text, /not both/)

  const emptyRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "validate_request", arguments: { session: "ses_overhead", validations: [] } },
    },
    deps,
  )
  assert.match((emptyRes?.result as { content: Array<{ text: string }> }).content[0].text, /non-empty array/)

  // Batch validate r1 and r2 in a single tool call.
  const batchRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "ses_overhead",
          validations: [
            { request: r1, verdict: "completed", "expected-result": "A passes", evidence: "test A passed" },
            { request: r2, verdict: "completed", "expected-result": "B passes", evidence: "test B passed" },
          ],
        },
      },
    },
    deps,
  )
  const batchText = (batchRes?.result as { content: Array<{ text: string }> }).content[0].text
  assert.equal((batchText.match(/rattorney\.validation/g) ?? []).length, 2)
  const batchPayload = parseAckJson(batchText) as { state: string; requests: Array<{ id: string; state: string }> }
  assert.equal(batchPayload.state, "working")
  assert.equal(batchPayload.requests.find((r) => r.id === r1)?.state, "accepted")
  assert.equal(batchPayload.requests.find((r) => r.id === r2)?.state, "accepted")
  assert.equal(batchPayload.requests.find((r) => r.id === r3)?.state, "open")

  // Single-item validate_request remains fully compatible for r3.
  const singleRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "ses_overhead",
          request: r3,
          verdict: "completed",
          "expected-result": "C passes",
          evidence: "test C passed",
        },
      },
    },
    deps,
  )
  const singlePayload = parseAckJson((singleRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
    state: string
  }
  assert.equal(singlePayload.state, "validated")

  // read_request schema tells agents to omit prompt when IDE hooks are active, and validate_request omits expected-result.
  const list = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 6, method: "tools/list" }, deps)
  const listedTools = (
    list?.result as {
      tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }>
    }
  ).tools
  const readTool = listedTools.find((t) => t.name === "read_request")!
  const validateTool = listedTools.find((t) => t.name === "validate_request")!
  assert.match(readTool.inputSchema.properties.prompt.description ?? "", /Optional when IDE hooks are active/i)
  assert.match(validateTool.description, /omit expected-result/i)
  assert.match(validateTool.description, /validations/)
})

test("MCP tools/list keeps tasks/incidents/memories while compressing schema and pruning inactive repo/catalog fields", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-mcp-compact-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const plainRepo = join(scratch, "plain-repo")
  const reqRepo = join(scratch, "req-repo")
  const catalogDir = join(scratch, "focus-state")
  mkdirSync(plainRepo, { recursive: true })
  mkdirSync(join(reqRepo, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(join(reqRepo, ".reqcoon", "projects", "demo.json"), JSON.stringify({ id: "demo" }), "utf8")

  const envWithoutCatalog = { ...emptyFocusMachine(catalogDir) }

  // Plain repo without .reqcoon or ability catalog keeps all 24 task/incident/memory/request tools while pruning inactive properties.
  const plainRes = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    makeDeps({ repoRoot: plainRepo, env: envWithoutCatalog }),
  )
  const plainTools = (
    plainRes?.result as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>
    }
  ).tools
  const plainNames = plainTools.map((tool) => tool.name)
  assert.equal(plainNames.includes("list_tasks"), true)
  assert.equal(plainNames.includes("list_incidents"), true)
  assert.equal(plainNames.includes("list_memories"), true)

  const readItemProps = (
    (plainTools.find((tool) => tool.name === "read_request")!.inputSchema.properties.requests as {
      items: { properties: Record<string, unknown> }
    }).items.properties
  )
  assert.equal("requirements" in readItemProps, false)
  assert.equal("concepts" in readItemProps, false)
  const createProps = plainTools.find((tool) => tool.name === "create_task")!.inputSchema.properties
  assert.equal("requirements" in createProps, false)
  // SRQ-RAT-181: rattorney owns ordered task steps independently of abilities.json.
  assert.equal("taskFocus" in createProps, true)
  const updateProps = plainTools.find((tool) => tool.name === "update_task")!.inputSchema.properties
  assert.equal("requirements" in updateProps, false)
  assert.equal("taskFocus" in updateProps, true)
  assert.equal("focusStep" in updateProps, true)

  // Compact total size stays well below the previous ~29.2 KB payload (accounting for SRQ-RAT-210 handoff, SRQ-RAT-217..219 onNoReply/triage, SRQ-RAT-226 request holds, SRQ-RAT-002/052 blockedPaths, and SRQ-RAT-181 catalog-independent taskFocus/focusStep).
  const totalBytes = JSON.stringify(plainTools).length
  assert.ok(totalBytes < 24_000, `expected compact tools/list < 24000B, got ${totalBytes}B`)
  const coreBytes =
    JSON.stringify(plainTools.find((tool) => tool.name === "read_request")).length +
    JSON.stringify(plainTools.find((tool) => tool.name === "validate_request")).length
  assert.ok(coreBytes < 5_000, `expected read_request+validate_request < 5000B, got ${coreBytes}B`)

  // Repo with .reqcoon manifest, registered reqcoon, and ability catalog exposes requirements, concepts, taskFocus, and focusStep.
  const registryPath = join(scratch, "cmoniq-tools.json")
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      tools: {
        rattorney: { package: "@cmoniq/cmoniq-rattorney", enabled: true },
        reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true },
        rizzstructions: { package: "@cmoniq/cmoniq-rizzstructions", enabled: true },
      },
    }),
    "utf8",
  )
  const envWithCatalog = { ...envWithoutCatalog, CMONIQ_TOOLS_FILE: registryPath }
  writeAbilityCatalog(["domain:general-development"], envWithCatalog)
  const fullRes = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    makeDeps({ repoRoot: reqRepo, env: envWithCatalog }),
  )
  const fullTools = (
    fullRes?.result as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>
    }
  ).tools
  const fullReadItemProps = (
    (fullTools.find((tool) => tool.name === "read_request")!.inputSchema.properties.requests as {
      items: { properties: Record<string, unknown> }
    }).items.properties
  )
  assert.equal("requirements" in fullReadItemProps, true)
  assert.equal("concepts" in fullReadItemProps, true)
  const fullUpdateProps = fullTools.find((tool) => tool.name === "update_task")!.inputSchema.properties
  assert.equal("requirements" in fullUpdateProps, true)
  assert.equal("taskFocus" in fullUpdateProps, true)
  assert.equal("focusStep" in fullUpdateProps, true)
  assert.equal(fullTools.some((tool) => tool.name === "focus_work"), true)

  // SRQ-REQ-081 & SRQ-AIA-014: disabling reqcoon hides requirement properties; disabling rattorney hides focus_work.
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      tools: {
        rattorney: { package: "@cmoniq/cmoniq-rattorney", enabled: false },
        reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: false },
        rizzstructions: { package: "@cmoniq/cmoniq-rizzstructions", enabled: true },
      },
    }),
    "utf8",
  )
  const disabledRes = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    makeDeps({ repoRoot: reqRepo, env: envWithCatalog }),
  )
  const disabledTools = (
    disabledRes?.result as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>
    }
  ).tools
  const disabledReadProps = (
    (disabledTools.find((tool) => tool.name === "read_request")!.inputSchema.properties.requests as {
      items: { properties: Record<string, unknown> }
    }).items.properties
  )
  assert.equal("requirements" in disabledReadProps, false)
  assert.equal("concepts" in disabledReadProps, false)
  assert.equal(disabledTools.some((tool) => tool.name === "focus_work"), false)
})

test("SRQ-RAT-139: contract publisher derives agentic IDE automatically from ide-adapter env", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-contract-ide-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const service = await startFakeService(t, stateDir)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses-ide", prompt: "publish with detected ide" })
  await engine.recordReading({
    session: "ses-ide",
    requests: [{ "requested-action": "detect ide", "expected-result": "program matches ide" }],
  })

  for (const [envPatch, expectedProgram] of [
    [{ ANTIGRAVITY_CONVERSATION_ID: "ses-ide" }, "antigravity"],
    [{ CLAUDE_CODE_SESSION_ID: "ses-ide" }, "claude-code"],
    [{ CODEX_THREAD_ID: "ses-ide" }, "codex"],
    [{ OPENCODE_SESSION_ID: "ses-ide" }, "opencode"],
  ] as const) {
    const publisher = createContractPublisher({
      engine,
      store,
      env: { RIZZSTRUCTIONS_STATE_DIR: stateDir, ...envPatch },
    })
    await publisher.publish("ses-ide")
    assert.equal(service.publications.at(-1)?.program, expectedProgram)
  }
})

test("SRQ-RAT-182: the focus of a claimed task reaches the session of the detected agentic IDE", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-focus-ide-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const service = await startFakeService(t, stateDir)
  const abilities = ["domain:general-development"]

  for (const [envPatch, expectedProgram] of [
    [{ ANTIGRAVITY_CONVERSATION_ID: "ses-focus" }, "antigravity"],
    [{ CLAUDE_CODE_SESSION_ID: "ses-focus" }, "claude-code"],
    [{ CODEX_THREAD_ID: "ses-focus" }, "codex"],
    [{ OPENCODE_SESSION_ID: "ses-focus" }, "opencode"],
  ] as const) {
    const env = { RIZZSTRUCTIONS_STATE_DIR: stateDir, CMONIQ_WORK_FOCUS_STATE_DIR: join(stateDir, "focus"), ...envPatch }
    const work = new WorkEngine(new MemoryStore(), undefined, { env, readCatalog: () => ({ abilities, focusProfiles: {} }) })
    const task = await work.createTask({ title: "Task with a focus", project: "rattorney", taskFocus: [{ label: "Implement", abilities }] })
    assert.ok(task.ok && task.value, task.detail)

    await work.claimTask({ taskId: task.value.id, sessionId: "ses-focus" })
    await work.releaseTask({ taskId: task.value.id, sessionId: "ses-focus" })
    assert.deepEqual(
      service.publications.splice(0).map(({ program, value }) => ({ program, focus: value.focus })),
      [
        { program: expectedProgram, focus: { abilities } },
        { program: expectedProgram, focus: { abilities: [], unloaded: true } },
      ],
    )
  }
})

test("SRQ-RAT-182: an unloaded focus stays unloaded while the contract changes, until a new focus is set", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-focus-unloaded-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const service = await startFakeService(t, stateDir)
  const env = { ...serviceEnv(stateDir), CMONIQ_WORK_FOCUS_STATE_DIR: join(stateDir, "focus") }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const work = new WorkEngine(store, undefined, { env })
  const publisher = createContractPublisher({ engine, store, env })
  const focusAfter = async (prompt: string): Promise<unknown> => {
    await engine.recordPrompt({ session: "ses-unloaded", prompt })
    await publisher.publish("ses-unloaded")
    return service.publications.at(-1)?.value.focus
  }

  assert.equal(await focusAfter("a session that never had a focus"), undefined)

  writeFocus("ses-unloaded", { requests: [], abilities: ["domain:testing"], setAt: 1, toolCalls: 0 }, env)
  assert.deepEqual(await focusAfter("work with a focus"), { abilities: ["domain:testing"] })

  const task = await work.createTask({ title: "Task without a focus", project: "rattorney" })
  assert.ok(task.ok && task.value, task.detail)
  await work.claimTask({ taskId: task.value.id, sessionId: "ses-unloaded" })
  assert.deepEqual(await focusAfter("the claim cleared the focus"), { abilities: [], unloaded: true })

  writeFocus("ses-unloaded", { requests: [], abilities: ["domain:writing"], setAt: 2, toolCalls: 0 }, env)
  assert.deepEqual(await focusAfter("a new focus"), { abilities: ["domain:writing"] })
})
}
