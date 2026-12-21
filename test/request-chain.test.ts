/**
 * Proves TST-RAT-179: a shell command that starts with `rattorney request` (SRQ-RAT-179).
 *
 * The `rattorney request` command passes the write gate and the read budget, and every further
 * command of the shell command - a pipe, a redirect and a chain included - is judged on the
 * session state after the `rattorney request` command.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { RequestContractEngine } from "../src/core/engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { splitRequestChain } from "../src/core/request-chain.js"

const SESSION = "ses_chain"
const READING = `rattorney request reading --session ${SESSION} --json '{"requests":[{"requested-action":"fix | the; bug > now","expected-result":"done && green"}]}'`
const BLOCKING = `rattorney request reading --session ${SESSION} --json '{"requests":[{"requested-action":"fix it","expected-result":"done","ambiguity":{"text":"which bug?","verdict":"Blocking"}}]}'`
const CHAT = `rattorney request reading --session ${SESSION} --chat "thanks, nothing to do"`

/** A session whose governing message has no reading yet. */
async function unreadSession(): Promise<RequestContractEngine> {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: SESSION, prompt: "fix the bug", origin: "user" })
  return engine
}

async function allowed(engine: RequestContractEngine, command: string): Promise<boolean> {
  return (await engine.checkGate({ session: SESSION, tool: "bash", input: { command } })).allowed
}

test("a pipe and a redirect after the reading are allowed before any reading", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${READING} 2>&1 | grep ok`), true)
  assert.equal(await allowed(engine, `${READING} >/dev/null`), true)
  assert.equal(await allowed(engine, `${CHAT} 2>&1 | tail -3`), true)
})

test("a write chained after a reading with a request is judged after the reading and allowed", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${READING} && touch x`), true)
  assert.equal(await allowed(engine, `${READING}; touch x`), true)
  assert.equal(await allowed(engine, `${READING} || touch x`), true)
  assert.equal(await allowed(engine, `${READING} > reading.json`), true, "the redirect into a file is a further command")
})

test("a write chained after a chat note is refused, because the chat note raises no work", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${CHAT} && touch x`), false)
})

test("a write chained after a reading with a blocking ambiguity is refused", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${BLOCKING} && touch x`), false)
})

test("a write chained after another rattorney request command is judged on the state that command leaves", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `rattorney request status --session ${SESSION} | head -3`), true)
  assert.equal(await allowed(engine, `rattorney request status --session ${SESSION} && touch x`), false)

  await engine.recordReading({ session: SESSION, requests: [{ "requested-action": "fix", "expected-result": "done" }] })
  assert.equal(await allowed(engine, `rattorney request status --session ${SESSION} && touch x`), true)
})

test("a shell command that does not start with rattorney request is judged as before", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `cd /repo && ${READING}`), false)
})

test("a reading the gate cannot read from the command leaves the further commands on the state before it", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `rattorney request reading --session ${SESSION} --json "$(cat reading.json)" && touch x`), false)
})

test("the read budget charges nothing for the reading and judges the further commands after it (SRQ-RAT-140)", async () => {
  const engine = await unreadSession()
  const budget = createReadBudgetTool({ engine, limit: 1 })
  const shell = (command: string) => ({ kind: "tool.before", ide: "claude-code", sessionId: SESSION, tool: "bash", command }) as const
  const refused = async (command: string) => (await budget.handle(shell(command))).some((action) => action.kind === "refuse")

  for (let i = 0; i < 3; i++) assert.equal(await refused(`${READING} 2>&1 | grep ok`), false)
  assert.equal(await refused(`rattorney request status --session ${SESSION} >/dev/null`), false, "a redirect reads nothing")
  assert.equal(await refused(`rattorney request status --session ${SESSION} | head -3`), false, "the first read of the budget")
  assert.equal(await refused(`rattorney request status --session ${SESSION} | head -3`), true, "the read past the limit")
})

test("the rattorney request command ends at the first operator or redirect outside its quotes", () => {
  assert.deepEqual(splitRequestChain(`${READING} 2>&1 | grep ok`)?.rest, "true 2>&1 | grep ok")
  assert.equal(splitRequestChain(READING)?.rest, "")
  assert.equal(splitRequestChain(`${READING} | grep ok`)?.words[2], "reading")
  assert.equal(splitRequestChain(`cd x && ${READING}`), undefined)
  assert.equal(splitRequestChain(`rattorney request reading --json "$(cat f)"`), undefined)
})

test("the refusal of a reading behind a cd names the shape that passes", async () => {
  const engine = await unreadSession()
  const gate = await engine.checkGate({ session: SESSION, tool: "bash", input: { command: `cd /repo && ${READING}` } })
  assert.equal(gate.allowed, false)
  assert.match(gate.reason ?? "", /run `rattorney request reading \.\.\.` as a command of its own, first, without a `cd` before it/)
  const plain = await engine.checkGate({ session: SESSION, tool: "bash", input: { command: "touch x" } })
  assert.doesNotMatch(plain.reason ?? "", /without a `cd`/)
})
