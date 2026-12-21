import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  toolChangesSomething,
} from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"

test("a reading may cite the requirements of several projects", async () => {
  const engine = new RequestContractEngine(new MemoryStore(), undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_multi", prompt: "Bind two projects." })

  const read = await engine.recordReading({
    session: "ses_multi",
    requests: [
      {
        "requested-action": "bind two projects",
        "expected-result": "both projects are cited",
        requirements: ["SRQ-RAT-015", "UC-HRN-001", "SRQ-HRN-025"],
      },
    ],
  })

  assert.equal(read.ok, true)
  // Every id names its own project - the project comes from the prefix of the id.
  assert.deepEqual(read.record?.requests[0].reading?.requirements, [
    { project: "rattorney", srqs: ["SRQ-RAT-015"] },
    { project: "simon_ide", ucs: ["UC-HRN-001"], srqs: ["SRQ-HRN-025"] },
  ])
})

test("a reading without requirements keeps the shape it had before the binding existed", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_plain", prompt: "No requirement here." })

  const read = await engine.recordReading({
    session: "ses_plain",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true)
  // The field is left out entirely - a record of the old shape stays a record of that shape.
  assert.equal("requirements" in (read.record?.requests[0].reading ?? {}), false)
})

test("a citation that cannot be resolved is refused", async () => {
  const engine = new RequestContractEngine(new MemoryStore(), undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_wrong", prompt: "Cite wrongly." })

  // An id whose prefix names a project that this workspace does not register.
  const unknownPrefix = await engine.recordReading({
    session: "ses_wrong",
    requests: [
      {
        "requested-action": "cite wrongly",
        "expected-result": "the citation is refused",
        requirements: ["SRQ-ZZZ-015"],
      },
    ],
  })
  assert.equal(unknownPrefix.ok, false)
  assert.match(unknownPrefix.message, /ZZZ/)

  // A value that is not a plain id at all.
  await engine.recordPrompt({ session: "ses_shape", prompt: "Cite with the wrong shape." })
  const notAnId = await engine.recordReading({
    session: "ses_shape",
    requests: [
      {
        "requested-action": "cite with the wrong shape",
        "expected-result": "the citation is refused",
        requirements: ["SRQ-RAT-015", { project: "rattorney", srqs: ["SRQ-RAT-015"] } as never],
      },
    ],
  })
  assert.equal(notAnId.ok, false)
  // The refusal names the rule and the example of the rule.
  assert.match(notAnId.message, /SRQ-RAT-140/)
})

test("read-only reqcoon lookups pass before reading while mutating reqcoon commands remain gated", () => {
  assert.equal(toolChangesSomething("bash", { command: "reqcoon search --project rattorney gate" }), false)
  assert.equal(toolChangesSomething("bash", { command: "cd ~/simon_ide && reqcoon show SRQ-RAT-015 --chain --tests" }), false)
  assert.equal(toolChangesSomething("bash", { command: 'reqcoon ontology "land on main" --json' }), false)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon ontology --check" }), false)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon ontology --json > graph.json" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon ontology land && reqcoon sync" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon report --root ~/simon_ide --json" }), false)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon attest --system rattorney" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon review --system rattorney --status fulfilled" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon search --project rattorney gate > out.txt" }), true)
})
