/**
 * Proves TST-RAT-178: the messages of a session and the answers of the request tools (SRQ-RAT-178).
 *
 * The messages of a session answer with the full text of the governing message and nothing
 * else; each option adds the part it names, under the same name on the command line and in the
 * tools. A request command answers with the ids and the states of the message and of its
 * requests - the text of the message stays out of the context of the agent.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import type { MessageOrigin } from "../src/core/model.js"
import { runRequestTool, requestToolSchema } from "../src/adapters/request-tool-core.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

const SESSION = "ses_views"
const IDE = "claude-code"
const PROMPTS: Array<{ text: string; origin: MessageOrigin }> = [
  { text: "first: fix the resolver", origin: "user" },
  { text: "probe: are you there?", origin: "program" },
  { text: "second: and the tests\nwith a second line", origin: "user" },
  { text: "wakeup: the build is done", origin: "program" },
]
const OPTIONS = ["fields", "sources", "reading", "history", "all-origins", "full"] as const

async function setup() {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  for (const [n, prompt] of PROMPTS.entries()) {
    await engine.recordPrompt({
      session: SESSION,
      prompt: prompt.text,
      origin: prompt.origin,
      ide: IDE,
      fields: { promptId: `p${n + 1}`, cwd: "/repo" },
      sources: { promptId: { ide: IDE, field: "prompt_id" }, cwd: { ide: IDE, field: "cwd" } },
    })
    // The id of a message carries its stamp: two prompts in one millisecond would share it.
    await sleep(3)
  }
  const host = { engine, store, session: SESSION }
  const cli = async (...args: string[]) => runCliCapture(["request", ...args], store)
  const tool = async (args: Record<string, unknown>) => runRequestTool("list_session_requests", args, host)
  return { store, engine, host, cli, tool }
}

test("the messages of a session answer with the full text of the governing message and nothing else", async () => {
  const { cli, tool } = await setup()
  const out = await cli("session", "--session", SESSION)
  assert.equal(out.code, 0)
  assert.equal(out.out, `${PROMPTS[2].text}\n`)
  assert.equal(await tool({}), PROMPTS[2].text)
})

test("each option adds exactly the part it names", async () => {
  const { cli } = await setup()
  const view = async (...options: string[]) =>
    parseMarkedJson((await cli("session", "--session", SESSION, ...options.map((o) => `--${o}`))).out).messages as Array<
      Record<string, unknown>
    >

  const fields = await view("fields")
  assert.deepEqual(fields.map((m) => m.text), [PROMPTS[2].text])
  assert.deepEqual(Object.keys(fields[0]).sort(), ["fields", "id", "ide", "index", "origin", "text"])
  assert.deepEqual(fields[0].fields, { promptId: "p3", cwd: "/repo" })
  assert.equal(fields[0].index, 3)

  const sources = await view("sources")
  assert.deepEqual(Object.keys(sources[0]).sort(), ["fields", "id", "ide", "index", "origin", "sources", "text"])
  assert.deepEqual(sources[0].sources, { promptId: { ide: IDE, field: "prompt_id" }, cwd: { ide: IDE, field: "cwd" } })

  const history = await view("history")
  assert.deepEqual(history.map((m) => m.text), [PROMPTS[0].text, PROMPTS[2].text])
  assert.deepEqual(Object.keys(history[0]).sort(), ["id", "text"])

  const allOrigins = await view("all-origins")
  assert.deepEqual(allOrigins.map((m) => m.text), [PROMPTS[2].text, PROMPTS[3].text])

  const both = await view("history", "all-origins")
  assert.deepEqual(both.map((m) => m.text), PROMPTS.map((p) => p.text))

  const full = await view("full")
  assert.deepEqual(full.map((m) => m.text), PROMPTS.map((p) => p.text))
  assert.ok(full.every((m) => m.sources && m.fields && m.origin && m.index && m.state && Array.isArray(m.requests)))
})

test("the reading option adds message reading and requests on both CLI and tool", async () => {
  const { cli, tool, engine } = await setup()
  await engine.recordReading({
    session: SESSION,
    facts: "User wants the tests fixed too.",
    "self-disclosure": "User wants thorough coverage.",
    requests: [
      {
        title: "Fix tests",
        "requested-action": "fix the failing tests",
        "expected-result": "all tests pass",
        "higher-goal": "keep CI green",
      },
    ],
  })

  const cliOut = parseMarkedJson((await cli("session", "--session", SESSION, "--reading")).out)
  const toolOut = parseMarkedJson(await tool({ reading: true }))
  assert.deepEqual(toolOut, cliOut)
  assert.equal(cliOut.messages.length, 1)
  const msg = cliOut.messages[0]
  assert.deepEqual(Object.keys(msg).sort(), ["id", "message", "requests", "state", "text"])
  assert.equal(msg.state, "working")
  assert.equal(msg.message.facts, "User wants the tests fixed too.")
  assert.equal(msg.message["self-disclosure"], "User wants thorough coverage.")
  assert.equal(msg.requests.length, 1)
  assert.equal(msg.requests[0].reading["higher-goal"], "keep CI green")
})

test("the tools carry the options under the names of the command line and answer the same", async () => {
  const { cli, tool } = await setup()
  const properties = (requestToolSchema("list_session_requests") as { properties: Record<string, unknown> }).properties
  for (const option of OPTIONS) {
    assert.deepEqual(properties[option], { type: "boolean" }, `the tool declares ${option}`)
    const fromCli = parseMarkedJson((await cli("session", "--session", SESSION, `--${option}`)).out)
    const fromTool = parseMarkedJson(await tool({ [option]: true }))
    assert.deepEqual(fromTool, fromCli, `--${option} answers the same on both interfaces`)
  }
})

test("a session without a message answers that no message is on record", async () => {
  const { cli } = await setup()
  const out = await cli("session", "--session", "ses_empty")
  assert.equal(out.code, 0)
  assert.match(out.out, /No message is on record for the session "ses_empty"/)
})

test("a request command answers with the ids and the states of the message and of its requests", async () => {
  const { cli, store } = await setup()
  const secretText = "the text of a prompt that must stay out of the answer"
  const prompted = await cli("prompt", "--session", "ses_ack", "--text", secretText)
  const reading = await cli(
    "reading",
    "--session",
    "ses_ack",
    "--json",
    JSON.stringify({
      facts: `observed context: ${secretText}`,
      requests: [{ "requested-action": `handle ${secretText}`, "expected-result": "done" }],
    }),
  )
  const requestId = parseMarkedJson(reading.out).raisedIds[0] as string
  const question = await cli("clarify", "--session", "ses_ack", "--request", requestId, "--question", "which resolver?")
  const validation = await cli(
    "validation",
    "--session",
    "ses_ack",
    "--request",
    requestId,
    "--verdict",
    "completed",
    "--expected-result",
    "done",
    "--evidence",
    "seen",
  )
  const response = await cli("response", "--session", "ses_ack", "--text", secretText)

  const [record] = await store.listMessagesBySession("ses_ack")
  for (const [name, out] of Object.entries({ prompted, reading, question, validation, response })) {
    assert.ok(!out.out.includes(secretText), `${name} leaves the text of the message out`)
    const answer = parseMarkedJson(out.out)
    assert.equal(answer.record.id, record.id, `${name} names the message`)
    assert.deepEqual(Object.keys(answer.record).sort(), ["id", "requests", "state"], `${name} answers ids and states`)
    for (const request of answer.record.requests) assert.deepEqual(Object.keys(request).sort(), ["id", "state"])
  }
  assert.deepEqual(parseMarkedJson(reading.out).record.requests, [{ id: requestId, state: "open" }])
})

test("program-only history keeps the governing prompt and full includes earlier programs", async () => {
  const { engine, tool } = await setup()
  const session = "programs"
  await engine.recordPrompt({ session, prompt: "start", origin: "program" })
  await sleep(3)
  await engine.recordPrompt({ session, prompt: "finish", origin: "program" })
  const history = parseMarkedJson(await tool({ session, history: true }))
  assert.deepEqual(history.messages.map((m: { text: string }) => m.text), ["finish"])
  const full = parseMarkedJson(await tool({ session, full: true }))
  assert.deepEqual(full.messages.map((m: { text: string }) => m.text), ["start", "finish"])
})

test("tool acknowledgements include the current states without the prompt or reading", async () => {
  const { host, engine } = await setup()
  const secretText = "private prompt content"
  await engine.recordPrompt({ session: SESSION, prompt: secretText, origin: "unknown" })
  const steps = [
    [
      "read_request",
      {
        facts: `observed context: ${secretText}`,
        requests: [{ "requested-action": `handle ${secretText}`, "expected-result": "done" }],
      },
    ],
    ["clarify_request", { question: "which resolver?" }],
    ["validate_request", { verdict: "completed", "expected-result": "done", evidence: "verified" }],
  ] as const
  for (const [name, args] of steps) {
    const answer = await runRequestTool(name, args, host)
    const record = await engine.governingRecord(SESSION)
    assert.ok(record)
    assert.equal(record.requests.length, 1)
    assert.ok(!answer.includes(secretText), name)
    const line = answer.split("\n").find((part) => part.startsWith("{"))
    assert.ok(line, answer)
    assert.deepEqual(JSON.parse(line), {
      id: record.id,
      state: record.state,
      requests: record.requests.map(({ id, state }) => ({ id, state })),
    })
  }
})
