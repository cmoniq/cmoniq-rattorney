import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  InvalidTagError,
  MemoryEngine,
  MemoryStore,
  RATTORNEY_MCP_TOOLS,
  RequestContractEngine,
  SqliteStore,
  TAG_MAX_LENGTH,
  TAG_RULE,
  WorkEngine,
  buildTaskHistory,
  handleRattorneyMcpRequest,
} from "../src/index.js"
import { diffTaskSince } from "../src/core/task-diff.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { LiveRequestsResponse } from "../src/ui/requests-model.js"
import type { TaskOverviewResponse } from "../src/ui/task-overview-model.js"
import type { IncidentOverviewResponse } from "../src/ui/work-records-model.js"
import { schemaRefuses } from "./json-schema-lite.js"
import { runCliCapture } from "./work-cli-helpers.js"

function mcpSchema(name: string): Record<string, unknown> {
  const tool = RATTORNEY_MCP_TOOLS.find((entry) => entry.name === name)
  assert.ok(tool, `expected MCP tool ${name}`)
  return tool.inputSchema as unknown as Record<string, unknown>
}

describe("SRQ-RAT-198: optional item tags across tasks, incidents, memories, live requests, and stores", () => {
  it("enforces TAG_RULE identically across schemas, engines, CLI, and MCP while trimming and deduplicating", async () => {
    const store = new MemoryStore()
    await store.init()
    const work = new WorkEngine(store)
    const memories = new MemoryEngine(store)
    const engine = new RequestContractEngine(store)
    const deps = { engine, store, work, memories, defaultSession: "ses_tags", warn: () => {} }

    const validTags = ["  area:ui ", "project:alpha-core", "tool_finder", "v1.2/rc-1", "area:ui"]
    const expectedTags = ["area:ui", "project:alpha-core", "tool_finder", "v1.2/rc-1"]

    const createdTask = await work.createTask({ title: "Tagged task", project: "rattorney", tags: validTags })
    assert.equal(createdTask.ok, true, createdTask.detail)
    assert.deepEqual(createdTask.value?.tags, expectedTags)

    const createdInc = await work.createIncident({
      title: "Tagged incident",
      project: "rattorney",
      severity: "medium",
      tags: validTags,
    })
    assert.equal(createdInc.ok, true, createdInc.detail)
    assert.deepEqual(createdInc.value?.tags, expectedTags)

    const createdMem = await memories.add({
      title: "Tagged memory",
      body: "Retain lowercase tags.",
      tags: validTags,
    })
    assert.deepEqual(createdMem.tags, expectedTags)

    const badSamples = ["Area:UI", "has space", "", "   ", "-leading", "trailing-", "double--dash", "x".repeat(TAG_MAX_LENGTH + 1)]
    for (const bad of badSamples) {
      assert.equal(schemaRefuses(mcpSchema("create_task"), { title: "T", project: "p", tags: [bad] }), true, `create_task schema should refuse ${JSON.stringify(bad)}`)
      assert.equal(schemaRefuses(mcpSchema("report_incident"), { title: "I", project: "p", tags: [bad] }), true, `report_incident schema should refuse ${JSON.stringify(bad)}`)
      assert.equal(schemaRefuses(mcpSchema("add_memory"), { body: "B", tags: [bad] }), true, `add_memory schema should refuse ${JSON.stringify(bad)}`)

      const badTask = await work.createTask({ title: "Bad", project: "rattorney", tags: [bad] })
      assert.equal(badTask.ok, false)
      assert.match(badTask.detail ?? "", new RegExp(TAG_RULE.example))

      const badInc = await work.createIncident({ title: "Bad", project: "rattorney", tags: [bad] })
      assert.equal(badInc.ok, false)
      assert.match(badInc.detail ?? "", new RegExp(TAG_RULE.example))

      await assert.rejects(
        () => memories.add({ title: "Bad", body: "Body", tags: [bad] }),
        (err: unknown) => err instanceof InvalidTagError && err.message.includes(TAG_RULE.example),
      )
    }

    // MCP add_memory surfaces InvalidTagError as JSON-RPC -32602.
    const badMemMcp = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "add_memory", arguments: { title: "Bad memory", body: "Body", tags: ["Bad Tag"] } },
      },
      deps,
    )
    assert.equal(badMemMcp?.error?.code, -32602)
    assert.match(badMemMcp?.error?.message ?? "", /Bad Tag/)
  })

  it("supports replace vs incremental tag edits, refuses mixing them, and tracks tag diffs in task history", async () => {
    const store = new MemoryStore()
    await store.init()
    const work = new WorkEngine(store)

    const t0 = await work.createTask({ title: "Mutable tags", project: "rattorney", tags: ["area:ui"] })
    assert.ok(t0.ok && t0.value)
    const taskId = t0.value.id
    const afterCreate = t0.value.updatedAt

    // Incremental add + remove in one write (pin a strictly later timestamp so warm sub-ms runs stay deterministic).
    const t1 = await work.updateTask(
      taskId,
      { addTags: ["release-2", "area:ui"], removeTags: ["missing-tag"] },
      { sessionId: "ses_edit", now: new Date(Date.parse(afterCreate) + 1000) },
    )
    assert.ok(t1.ok && t1.value)
    assert.deepEqual(t1.value.tags, ["area:ui", "release-2"])

    // History + diff capture the tag change (SRQ-RAT-135).
    const history = buildTaskHistory(t1.value)
    const diff = diffTaskSince(history, afterCreate)
    assert.ok(diff.changedFields.includes("tags"), `expected tags in changedFields: ${JSON.stringify(diff.changedFields)}`)

    // Refuses combining full replace with incremental edits.
    const mixedTask = await work.updateTask(taskId, { tags: ["ops"], addTags: ["area:ui"] }, { sessionId: "ses_edit" })
    assert.equal(mixedTask.ok, false)
    assert.match(mixedTask.detail ?? "", /not both/)

    // Full replace with [] clears tags cleanly.
    const clearedTask = await work.updateTask(taskId, { tags: [] }, { sessionId: "ses_edit" })
    assert.ok(clearedTask.ok && clearedTask.value)
    assert.equal(clearedTask.value.tags, undefined)

    // Incident incremental, mixed refusal, and full clear.
    const inc0 = await work.createIncident({ title: "Inc tags", project: "rattorney", tags: ["ops", "area:ui"] })
    assert.ok(inc0.ok && inc0.value)
    const inc1 = await work.updateIncident(inc0.value.id, { addTags: ["db"], removeTags: ["ops"] })
    assert.ok(inc1.ok && inc1.value)
    assert.deepEqual(inc1.value.tags, ["area:ui", "db"])

    const mixedInc = await work.updateIncident(inc0.value.id, { tags: [], removeTags: ["db"] })
    assert.equal(mixedInc.ok, false)
    assert.match(mixedInc.detail ?? "", /not both/)

    const clearedInc = await work.updateIncident(inc0.value.id, { tags: [] })
    assert.ok(clearedInc.ok && clearedInc.value)
    assert.equal(clearedInc.value.tags, undefined)

    // CLI supports repeatable and comma-separated --add-tag/--remove-tag/--tags/--clear-tags and refuses mixing.
    const cliAdd = await runCliCapture(
      ["task", "update", taskId, "--add-tag", "area:cli,ops", "--add-tag", "release-2"],
      store,
    )
    assert.equal(cliAdd.code, 0, cliAdd.err)
    const reloaded = await work.getTask(taskId)
    assert.deepEqual(reloaded?.tags, ["area:cli", "ops", "release-2"])

    const cliMix = await runCliCapture(
      ["task", "update", taskId, "--tags", "ops", "--add-tag", "area:ui"],
      store,
    )
    assert.equal(cliMix.code, 2)
    assert.match(cliMix.err, /cannot combine/i)

    const cliClear = await runCliCapture(["task", "update", taskId, "--clear-tags"], store)
    assert.equal(cliClear.code, 0, cliClear.err)
    assert.equal((await work.getTask(taskId))?.tags, undefined)
  })

  it("filters tasks, ready tasks, incidents, and memories with multi-tag AND across SQLite, Offline Cache, CLI, and MCP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rat-tags-sqlite-"))
    try {
      const sqlite = new SqliteStore({ path: join(dir, "rattorney.db") })
      await sqlite.init()
      const work = new WorkEngine(sqlite)
      const memories = new MemoryEngine(sqlite)
      const engine = new RequestContractEngine(sqlite)

      const tBoth = await work.createTask({ title: "Both tags", project: "rattorney", tags: ["area:ui", "release-2"] })
      const tOne = await work.createTask({ title: "One tag", project: "rattorney", tags: ["area:ui"] })
      const tNone = await work.createTask({ title: "No tags", project: "rattorney" })
      assert.ok(tBoth.ok && tOne.ok && tNone.ok)

      // Multi-tag AND in SQLite listTasks and listReadyTasks.
      assert.deepEqual(
        (await work.listTasks({ tags: ["area:ui", "release-2"] })).map((t) => t.id),
        [tBoth.value!.id],
      )
      assert.deepEqual(
        (await work.listReadyTasks({ tags: ["area:ui"] })).map((t) => t.id).sort(),
        [tBoth.value!.id, tOne.value!.id].sort(),
      )

      const incBoth = await work.createIncident({ title: "Inc both", project: "rattorney", tags: ["ops", "area:ui"] })
      const incOne = await work.createIncident({ title: "Inc one", project: "rattorney", tags: ["ops"] })
      const incNone = await work.createIncident({ title: "Inc none", project: "rattorney" })
      assert.ok(incBoth.ok && incOne.ok && incNone.ok)

      assert.deepEqual(
        (await work.listIncidents({ tags: ["ops", "area:ui"] })).map((i) => i.id),
        [incBoth.value!.id],
      )

      // Legacy memory containing a non-conforming uppercase/space tag stays readable and filterable.
      await sqlite.putMemory({
        id: "mem_2026-12-01_legacy-tag",
        schemaVersion: 1,
        type: "memory",
        title: "Legacy memory",
        date: "2026-12-01",
        tags: ["Legacy Tag", "area:ui"],
        body: "Written before TAG_RULE existed.",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      const legacyListed = await memories.list({ tags: ["Legacy Tag"] })
      assert.equal(legacyListed.length, 1)
      assert.equal(legacyListed[0]?.value.id, "mem_2026-12-01_legacy-tag")
      const legacySearched = await memories.search({ query: "before TAG_RULE", tags: ["Legacy Tag", "area:ui"] })
      assert.equal(legacySearched.length, 1)

      // CLI list / ready / incident list with repeatable --tags.
      const cliTasks = await runCliCapture(["task", "list", "--tags", "area:ui", "--tags", "release-2"], sqlite)
      assert.equal(cliTasks.code, 0, cliTasks.err)
      const parsedCliTasks = JSON.parse(cliTasks.out) as Array<{ id: string; tags?: string[] }>
      assert.deepEqual(parsedCliTasks.map((t) => t.id), [tBoth.value!.id])
      assert.deepEqual(parsedCliTasks[0]?.tags, ["area:ui", "release-2"])

      const cliReady = await runCliCapture(["task", "ready", "--tags", "area:ui,release-2"], sqlite)
      assert.equal(cliReady.code, 0, cliReady.err)
      const parsedCliReady = JSON.parse(cliReady.out) as Array<{ id: string }>
      assert.deepEqual(parsedCliReady.map((t) => t.id), [tBoth.value!.id])

      const cliInc = await runCliCapture(["incident", "list", "--tags", "ops,area:ui"], sqlite)
      assert.equal(cliInc.code, 0, cliInc.err)
      const parsedCliInc = JSON.parse(cliInc.out) as Array<{ id: string; tags?: string[] }>
      assert.deepEqual(parsedCliInc.map((i) => i.id), [incBoth.value!.id])
      assert.deepEqual(parsedCliInc[0]?.tags, ["ops", "area:ui"])

      // MCP list_tasks / list_ready_tasks / list_incidents AND filtering.
      const deps = { engine, store: sqlite, work, memories, defaultSession: "ses_mcp", warn: () => {} }
      const mcpTasks = await handleRattorneyMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: { tags: ["area:ui", "release-2"] } } },
        deps,
      )
      const mcpTaskList = JSON.parse((mcpTasks?.result as { content: Array<{ text: string }> }).content[0]!.text) as Array<{ id: string }>
      assert.deepEqual(mcpTaskList.map((t) => t.id), [tBoth.value!.id])

      const mcpInc = await handleRattorneyMcpRequest(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_incidents", arguments: { tags: ["ops", "area:ui"] } } },
        deps,
      )
      const mcpIncList = JSON.parse((mcpInc?.result as { content: Array<{ text: string }> }).content[0]!.text) as Array<{ id: string }>
      assert.deepEqual(mcpIncList.map((i) => i.id), [incBoth.value!.id])

      // Offline cache filter parity.
      const remote = new RemoteHttpStore({ url: "http://127.0.0.1:9", token: "test-tok" })
      const cached = new CachedRemoteStore({ remote, cacheDir: join(dir, "cache") })
      cached.snapshot.mergeDocs(
        "tasks",
        new Map([
          [tBoth.value!.id, { value: tBoth.value!, rev: "1-a" }],
          [tOne.value!.id, { value: tOne.value!, rev: "1-b" }],
        ]),
      )
      cached.snapshot.mergeDocs(
        "incidents",
        new Map([
          [incBoth.value!.id, { value: incBoth.value!, rev: "1-c" }],
          [incOne.value!.id, { value: incOne.value!, rev: "1-d" }],
        ]),
      )
      const offlineTasks = await cached.listTasks({ tags: ["area:ui", "release-2"] })
      assert.deepEqual(offlineTasks.map((t) => t.value.id), [tBoth.value!.id])
      const offlineIncs = await cached.listIncidents({ tags: ["ops", "area:ui"] })
      assert.deepEqual(offlineIncs.map((i) => i.value.id), [incBoth.value!.id])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("surfaces task/incident tags, tag facets, ?tags= filters, and inherited live-request tags in rattorney ui", async () => {
    const store = new MemoryStore()
    await store.init()
    const work = new WorkEngine(store)
    const contract = new RequestContractEngine(store, work)

    const t1 = await work.createTask({ title: "UI tagged task", project: "rattorney", tags: ["area:ui", "release-2"] })
    const t2 = await work.createTask({ title: "UI single tag", project: "rattorney", tags: ["area:ui"] })
    assert.ok(t1.ok && t1.value && t2.ok && t2.value)

    const inc = await work.createIncident({
      title: "UI tagged incident",
      project: "rattorney",
      severity: "high",
      tags: ["ops", "area:ui"],
    })
    assert.ok(inc.ok && inc.value)

    await contract.recordPrompt({ session: "ses_live_tags", prompt: "Inspect tagged live request." })
    const reading = await contract.recordReading({
      session: "ses_live_tags",
      requests: [
        {
          title: "Fix tagged UI work",
          "requested-action": "Update tagged view",
          "expected-result": "Inherited tags appear",
          taskId: t1.value.id,
          incidentId: inc.value.id,
        },
      ],
    })
    assert.equal(reading.ok, true, reading.message)

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const tasksRes = (await (await fetch(`${server.url}api/tasks?tags=area:ui,release-2`)).json()) as TaskOverviewResponse
      assert.deepEqual(tasksRes.tasks.map((t) => t.id), [t1.value.id])
      assert.deepEqual(tasksRes.tasks[0]?.tags, ["area:ui", "release-2"])
      assert.ok(tasksRes.tags.some((f) => f.name === "area:ui" && f.count === 2))
      assert.ok(tasksRes.tags.some((f) => f.name === "release-2" && f.count === 1))

      const searchRes = (await (await fetch(`${server.url}api/tasks?q=release-2`)).json()) as TaskOverviewResponse
      assert.deepEqual(searchRes.tasks.map((t) => t.id), [t1.value.id])

      const incRes = (await (await fetch(`${server.url}api/incidents`)).json()) as IncidentOverviewResponse
      assert.deepEqual(incRes.incidents[0]?.tags, ["ops", "area:ui"])
      assert.ok(incRes.tags.some((f) => f.name === "ops" && f.count === 1))

      const reqRes = (await (await fetch(`${server.url}api/requests`)).json()) as LiveRequestsResponse
      assert.equal(reqRes.requests.length, 1)
      assert.deepEqual(reqRes.requests[0]?.tags, ["area:ui", "release-2", "ops"])
    } finally {
      await server.close()
    }
  })
})
