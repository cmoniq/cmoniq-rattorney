import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  type RequirementContext,
} from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"
import { FakeRequirementLookup, FakeWorkEngine, claimedTask } from "./requirement-context-helpers.js"

/**
 * TST-RAT-188: the requirement gate of a reading.
 *
 * The gate runs after the link is resolved, so a reading can pass with the fresh requirement
 * context of the task it belongs to and not only with a search of the turn. A search of another
 * session never satisfies the gate.
 */

/** The context of a task, with the hash the wording of the requirement had. */
function taskContext(textHash: string): RequirementContext {
  return {
    source: "search",
    queries: [{ query: "requirement context", matches: 3 }],
    governing: [{ id: "SRQ-RAT-187", textHash }],
    concepts: ["pr-ready"],
  }
}

test("TST-RAT-188: the gate accepts a reading with a fresh inherited context and without a search", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-fresh", claimedTask("task:t-fresh", "ses_fresh", taskContext("aaaa1111")))
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "aaaa1111")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_fresh", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_fresh",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "the reading is on record")
  assert.equal(read.record?.requests[0].reading?.requirementContext?.source, "task")
})

test("TST-RAT-188: the gate refuses a stale context and names the changed requirements", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-stale", claimedTask("task:t-stale", "ses_stale", taskContext("aaaa1111")))
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "bbbb2222")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_stale", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_stale",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, false, "the reading is not on record")
  assert.match(read.message ?? "", /SRQ-RAT-187/)
  assert.match(read.message ?? "", /reqcoon show SRQ-RAT-187/)
  assert.match(read.message ?? "", /stale/)
})

test("TST-RAT-188: the gate accepts an unchecked context while reqcoon is silent and logs it", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-silent", claimedTask("task:t-silent", "ses_silent", taskContext("aaaa1111")))
  const lookup = new FakeRequirementLookup()
  lookup.silent = true
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_silent", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_silent",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "a context that cannot be checked is accepted")
})

test("TST-RAT-188: a reading without a prior lookup is accepted (coverage is enforced at write time)", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_bare", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_bare",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "reading passes without requiring a pre-reading search")
  assert.equal(read.record?.requests[0].reading?.requirementContext, undefined)
})

test("TST-RAT-188: the search of another session never attaches to this session's reading", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_other", "requirement context", 4)
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_mine", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_mine",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "the reading itself is accepted")
  assert.equal(
    read.record?.requests[0].reading?.requirementContext,
    undefined,
    "the search of another session does not create a requirement context for this session",
  )
})
