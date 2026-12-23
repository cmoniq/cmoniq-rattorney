import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  applyTaskCreateArguments,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  runCli,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
  type RequirementContext,
} from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"
import { FakeRequirementLookup, FakeWorkEngine, claimedTask } from "./requirement-context-helpers.js"

/**
 * TST-RAT-187: a request and a task carry a requirement context.
 *
 * The context says which requirements govern the work and how fresh that answer is: the
 * queries of the searches with their match counts, the governing ids with the text hash each
 * requirement had, the ontology concepts and the source the context came from.
 */

/** The ontology of a test workspace: one concept per requirement, one word to avoid. */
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

test("TST-RAT-187: a reading that cites requirements after a search keeps the queries, the hashes and the source", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_ctx", "requirement context", 7).hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_ctx", prompt: "Build the requirement context." })
  const read = await engine.recordReading({
    session: "ses_ctx",
    requests: [
      {
        "requested-action": "build the requirement context",
        "expected-result": "the reading carries the context",
        requirements: ["SRQ-RAT-187"],
      },
    ],
  })

  assert.equal(read.ok, true)
  const context = read.record?.requests[0].reading?.requirementContext
  assert.deepEqual(context, {
    source: "search",
    queries: [{ query: "requirement context", matches: 7 }],
    governing: [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }],
    concepts: ["pr-ready"],
  } satisfies RequirementContext)
})

test("TST-RAT-187: a reading without citations inherits the context of the linked task", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-1",
    claimedTask("task:t-1", "ses_task", {
      source: "search",
      queries: [{ query: "requirement context", matches: 3 }],
      governing: [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }],
      concepts: ["pr-ready"],
    }),
  )
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_task", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_task",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true)
  const context = read.record?.requests[0].reading?.requirementContext
  assert.equal(context?.source, "task", "the source names the task the context comes from")
  assert.deepEqual(context?.governing, [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }])
  assert.deepEqual(context?.concepts, ["pr-ready"])
})

test("TST-RAT-187: a reading that continues another request inherits its context", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_chain", "requirement context", 4).hash("SRQ-RAT-188", "320e46bb03810cd6")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_chain", prompt: "First the gate." })
  const first = await engine.recordReading({
    session: "ses_chain",
    requests: [
      {
        "requested-action": "build the gate",
        "expected-result": "the gate accepts an inherited context",
        requirements: ["SRQ-RAT-188"],
      },
    ],
  })
  assert.equal(first.ok, true)
  const firstId = first.record?.requests[0].id ?? ""

  await engine.recordPrompt({ session: "ses_chain", prompt: "Then the test." })
  const second = await engine.recordReading({
    session: "ses_chain",
    requests: [
      {
        "requested-action": "write the test",
        "expected-result": "the test proves the gate",
        continues: firstId,
      },
    ],
  })

  assert.equal(second.ok, true)
  const context = second.record?.requests[0].reading?.requirementContext
  assert.equal(context?.source, "continued", "the source names the continued request")
  assert.deepEqual(context?.governing, [{ id: "SRQ-RAT-188", textHash: "320e46bb03810cd6" }])
})

test("TST-RAT-187: the concepts of the context are the linked ones and the ones the agent names", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_concept", "requirement context", 2).hash("SRQ-RAT-153", "1111111111111111")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_concept", prompt: "Name the concepts." })
  const read = await engine.recordReading({
    session: "ses_concept",
    requests: [
      {
        "requested-action": "land the branch",
        "expected-result": "the branch is on main",
        requirements: ["SRQ-RAT-153"],
        concepts: ["landing"],
      },
    ],
  })

  assert.equal(read.ok, true)
  const context = read.record?.requests[0].reading?.requirementContext
  assert.deepEqual(context?.concepts, ["landing"])
})

test("TST-RAT-187: an unknown ontology concept is refused with the nearest concepts", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_unknown", "requirement context", 2)
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_unknown", prompt: "Name a concept." })
  const read = await engine.recordReading({
    session: "ses_unknown",
    requests: [
      {
        "requested-action": "land the branch",
        "expected-result": "the branch is on main",
        concepts: ["landing-branch"],
      },
    ],
  })

  assert.equal(read.ok, false)
  assert.match(read.message ?? "", /landing-branch/)
  assert.match(read.message ?? "", /landing/)
})

test("TST-RAT-187: a word the ontology asks to avoid is a warning, not a refusal", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_avoid", "requirement context", 2).hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_avoid", prompt: "Write the branch." })
  const read = await engine.recordReading({
    session: "ses_avoid",
    requests: [
      {
        "requested-action": "make the review-ready branch",
        "expected-result": "the branch carries the commits",
        requirements: ["SRQ-RAT-187"],
      },
    ],
  })

  assert.equal(read.ok, true, "the reading is on record")
  assert.match(read.message ?? "", /review-ready branch/)
  assert.match(read.message ?? "", /PR-ready branch/)
})

test("TST-RAT-187: a search under a claimed task replaces the context of the task and keeps the old one", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  const old: RequirementContext = {
    source: "search",
    queries: [{ query: "old context", matches: 1 }],
    governing: [{ id: "SRQ-RAT-187", textHash: "old00000000000000" }],
  }
  work.tasks.set("task:t-2", claimedTask("task:t-2", "ses_replace", old))
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_replace", "new context", 5).hash("SRQ-RAT-188", "320e46bb03810cd6")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_replace", prompt: "Read the new requirement." })
  const read = await engine.recordReading({
    session: "ses_replace",
    requests: [
      {
        "requested-action": "read the new requirement",
        "expected-result": "the task governs the new requirement",
        requirements: ["SRQ-RAT-188"],
      },
    ],
  })

  assert.equal(read.ok, true)
  const task = work.tasks.get("task:t-2")
  assert.deepEqual(
    task?.requirementContext?.governing,
    [{ id: "SRQ-RAT-188", textHash: "320e46bb03810cd6" }],
    "the context of the task is the one of the search",
  )
  assert.deepEqual(
    task?.requirementContextHistory,
    [old],
    "the context that was replaced stays in the history of the task",
  )
})

test("TST-RAT-187: a task takes the requirement ids and the text hash of every requirement", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "cb7ac7fdad83c6de")

  const created = await applyTaskCreateArguments(
    work,
    {
      title: "The requirement context",
      project: "rattorney",
      requirements: ["SRQ-RAT-187"],
    },
    { projects: TEST_PROJECTS, lookup },
  )

  assert.equal(created.ok, true)
  const task = created.ok ? created.value : undefined
  assert.ok(task, "the task was created")
  assert.deepEqual(task?.requirementContext?.governing, [
    { id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" },
  ])
  assert.deepEqual(task?.requirements, [{ project: "rattorney", srqs: ["SRQ-RAT-187"] }])
})

test("TST-RAT-187: the CLI and the MCP server take the requirement ids of a task", async () => {
  const store = new MemoryStore()
  // Stand up an isolated Reqcoon project manifest so standalone checkouts resolve SRQ-RAT-187 too.
  const workspaceDir = mkdtempSync(join(tmpdir(), "rattorney-req-ctx-"))
  mkdirSync(join(workspaceDir, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(workspaceDir, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({ system: { id: "rattorney", prefix: "RAT" } }),
    "utf8",
  )
  const originalCwd = process.cwd()
  process.chdir(workspaceDir)
  try {
    const cli = await runCli(
      [
        "task",
        "create",
        "--project",
        "rattorney",
        "--title",
        "The requirement ids of the CLI",
        "--requirements",
        "SRQ-RAT-187",
      ],
      store,
    )
    assert.equal(cli, 0, "the CLI created the task")

    const deps: RattorneyMcpDeps = {
      engine: new RequestContractEngine(store),
      store,
      work: new WorkEngine(store),
      defaultSession: "ses_task_ids",
      repoRoot: workspaceDir,
      warn: () => {},
    }
    const res = (await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_task",
          arguments: {
            title: "The requirement ids of the MCP server",
            project: "rattorney",
            requirements: ["SRQ-RAT-187"],
          },
        },
      },
      deps,
    )) as JsonRpcResponse
    const result = res.result as { isError?: boolean }
    assert.equal(result.isError, undefined, "the MCP server created the task")

    const tasks = await new WorkEngine(store).listTasks({ project: "rattorney" })
    assert.equal(tasks.length, 2, "both tasks were created")
    for (const task of tasks) {
      assert.deepEqual(
        task.requirements,
        [{ project: "rattorney", srqs: ["SRQ-RAT-187"] }],
        "the task carries the requirement ids",
      )
    }
  } finally {
    process.chdir(originalCwd)
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test("TST-RAT-187: the claimed task of a session publishes its context with its freshness", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-pub",
    claimedTask("task:t-pub", "ses_pub", {
      source: "search",
      governing: [{ id: "SRQ-RAT-187", textHash: "aaaa1111" }],
    }),
  )
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "aaaa1111")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  const fresh = await engine.claimedRequirementContext("ses_pub")
  assert.equal(fresh?.checked, true, "reqcoon answered the hashes")
  assert.deepEqual(fresh?.changed, [], "no requirement changed")
  assert.equal(fresh?.context.source, "search")

  lookup.hash("SRQ-RAT-187", "bbbb2222")
  const stale = await engine.claimedRequirementContext("ses_pub")
  assert.deepEqual(stale?.changed, ["SRQ-RAT-187"], "the changed requirement is named")
})
