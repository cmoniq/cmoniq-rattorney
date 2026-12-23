import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  type RequirementContext,
} from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"
import { FakeRequirementLookup, FakeWorkEngine, claimedTask } from "./requirement-context-helpers.js"

const ONTOLOGY = {
  concepts: [
    {
      id: "landing",
      label: "Branch landing",
      definition: "Integration of committed work from a worktree into its base branch.",
      aliases: ["land"],
      srqs: ["SRQ-RAT-153"],
    },
    {
      id: "pr-ready",
      label: "PR-ready branch",
      definition: "A branch that carries the commits of a batch task whose tests passed.",
      srqs: ["SRQ-RAT-187"],
      avoid: ["review-ready branch"],
    },
  ],
}

test("TST-RAT-187: an empty-governing search persists its context onto the request and linked task for later turns", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-none", claimedTask("task:t-none", "ses_none"))
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_none", "typo cleanup", 0)
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_none", prompt: "Fix a typo." })
  const first = await engine.recordReading({
    session: "ses_none",
    requests: [
      {
        "requested-action": "fix the typo",
        "expected-result": "the typo is fixed",
        concepts: ["landing"],
      },
    ],
  })

  assert.equal(first.ok, true)
  const firstReq = first.record?.requests[0]
  assert.deepEqual(firstReq?.reading?.requirementContext, {
    source: "search",
    queries: [{ query: "typo cleanup", matches: 0 }],
    concepts: ["landing"],
  } satisfies RequirementContext)
  assert.deepEqual(work.tasks.get("task:t-none")?.requirementContext, {
    source: "search",
    queries: [{ query: "typo cleanup", matches: 0 }],
    concepts: ["landing"],
  } satisfies RequirementContext)

  const status = await engine.claimedRequirementContext("ses_none")
  assert.equal(status?.checked, true)
  assert.deepEqual(status?.changed, [])

  lookup.searches.delete("ses_none")
  await engine.recordPrompt({ session: "ses_none", prompt: "Also fix the second typo." })
  const second = await engine.recordReading({
    session: "ses_none",
    requests: [{ "requested-action": "fix the second typo", "expected-result": "the second typo is fixed" }],
  })
  assert.equal(second.ok, true, "the linked task passes without searching again")
  assert.equal(second.record?.requests[0].reading?.requirementContext?.source, "task")

  await engine.recordPrompt({ session: "ses_none", prompt: "Continue off-task." })
  const continued = await engine.recordReading({
    session: "ses_none",
    requests: [
      {
        "requested-action": "wrap up the typo fix",
        "expected-result": "the wrap-up is done",
        taskId: null,
        continues: firstReq?.id,
      },
    ],
  })
  assert.equal(continued.ok, true, "the continuation inherits the empty-governing context")
  assert.equal(continued.record?.requests[0].reading?.requirementContext?.source, "continued")
})

test("TST-RAT-187: a search with no citations does not wipe an existing task requirement context", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  const existing: RequirementContext = {
    source: "search",
    queries: [{ query: "requirement context", matches: 2 }],
    governing: [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }],
    concepts: ["pr-ready"],
  }
  work.tasks.set("task:t-keep", claimedTask("task:t-keep", "ses_keep", existing))
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_keep", "side check", 0).hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_keep", prompt: "Continue the task." })
  const read = await engine.recordReading({
    session: "ses_keep",
    requests: [{ "requested-action": "continue the task", "expected-result": "the task progresses" }],
  })

  assert.equal(read.ok, true)
  assert.equal(read.record?.requests[0].reading?.requirementContext?.source, "task")
  assert.deepEqual(read.record?.requests[0].reading?.requirementContext?.governing, [
    { id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" },
  ])
  assert.deepEqual(work.tasks.get("task:t-keep")?.requirementContext, existing)
})

test("TST-RAT-187: continues inherits context from a completed request", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_done", "requirement context", 3).hash("SRQ-RAT-188", "320e46bb03810cd6")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_done", prompt: "First step." })
  const first = await engine.recordReading({
    session: "ses_done",
    requests: [
      {
        "requested-action": "build the gate",
        "expected-result": "the gate passes",
        requirements: ["SRQ-RAT-188"],
      },
    ],
  })
  const firstId = first.record?.requests[0].id ?? ""
  await engine.recordValidation({
    session: "ses_done",
    requestId: firstId,
    verdict: "completed",
    evidence: "all tests pass",
  })

  lookup.searches.delete("ses_done")
  await engine.recordPrompt({ session: "ses_done", prompt: "Follow-up polish." })
  const second = await engine.recordReading({
    session: "ses_done",
    requests: [
      {
        "requested-action": "polish the gate",
        "expected-result": "the polish passes",
        continues: firstId,
      },
    ],
  })
  assert.equal(second.ok, true)
  assert.equal(second.record?.requests[0].reading?.requirementContext?.source, "continued")
  assert.deepEqual(second.record?.requests[0].reading?.requirementContext?.governing, [
    { id: "SRQ-RAT-188", textHash: "320e46bb03810cd6" },
  ])
})
