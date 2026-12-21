import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildContractState,
  createContractPublisher,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  runCli,
  startRattorneyHttpServer,
  type RattorneyMcpDeps,
  type Store,
} from "../src/index.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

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
      throw new Error("the board is unreachable")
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
  assert.match(String(value.error), /the board is unreachable/, "the failure is the state of the namespace")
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
    "self-disclosure": "Simon is frustrated by repeated false blocks.",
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
    selfDisclosure: "Simon is frustrated by repeated false blocks.",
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
