/**
 * The continues id of a request: the id is tested explicitly, and an id that names no request
 * is refused.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { RequestContractEngine } from "../src/core/engine.js"
import { MemoryStore } from "../src/store/memory.js"

/** An engine whose session waits for the reading of its governing message. */
async function unreadEngine(session: string): Promise<RequestContractEngine> {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session, prompt: "Do A.", origin: "user" })
  return engine
}

test("a reading that continues a request that is not on record is refused, and the refusal names the id", async () => {
  const engine = await unreadEngine("ses_c")

  const refused = await engine.recordReading({
    session: "ses_c",
    requests: [{ "requested-action": "do B", "expected-result": "B done", continues: "no_such_request_r1" }],
  })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /no request no_such_request_r1 in the records this checkout can read/)
  assert.match(refused.message, /leave the continues field out/)

  // The reading is refused whole: none of its requests is on record.
  const records = await engine.viewSession("ses_c")
  assert.equal(records[0].requests.length, 0)
})

test("a reading whose continues id is empty is refused, not continued in silence", async () => {
  const engine = await unreadEngine("ses_e")

  const refused = await engine.recordReading({
    session: "ses_e",
    requests: [{ "requested-action": "do B", "expected-result": "B done", continues: "   " }],
  })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /the continues id is empty/)

  const records = await engine.viewSession("ses_e")
  assert.equal(records[0].requests.length, 0)
})
