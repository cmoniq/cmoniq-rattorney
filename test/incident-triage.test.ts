import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  buildIncidentTriageInfo,
  buildIncidentTriageSummaries,
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  STALE_INCIDENT_WITHOUT_TASKS_MS,
  WorkEngine,
  type Incident,
  type IncidentTriageSummary,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
  type Task,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

/**
 * Opt-in read-only triage projection for incidents (`SRQ-RAT-219`).
 *
 * Proves TST-RAT-219 — default incident listings remain unchanged while CLI `--triage`
 * and MCP `list_incidents({ triage: true })` attach deterministic read-only correlation
 * signals (`all-remediation-tasks-closed`, `remediation-task-missing`,
 * `no-remediation-tasks-stale`, `mitigated-without-root-cause`,
 * `resolved-with-open-remediation-tasks`, and fail-open `task-lookup-unavailable`).
 */

const NOW_ISO = "2026-12-30T12:00:00.000Z"
const NOW_MS = Date.parse(NOW_ISO)

function makeTask(overrides: Partial<Task> & { id: string; title: string }): Task {
  return {
    schemaVersion: 1,
    type: "task",
    project: "rattorney",
    status: "open",
    tags: [],
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "Remediation work",
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-21T08:00:00.000Z",
    ...overrides,
  }
}

function makeIncident(overrides: Partial<Incident> & { id: string; title: string }): Incident {
  return {
    schemaVersion: 1,
    type: "incident",
    project: "rattorney",
    severity: "high",
    status: "open",
    tags: [],
    remediationTaskIds: [],
    requestIds: [],
    commits: [],
    createdAt: "2026-12-29T12:00:00.000Z",
    updatedAt: "2026-12-29T12:00:00.000Z",
    ...overrides,
  }
}

function makeMcpDeps(store: MemoryStore): RattorneyMcpDeps {
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_inc_triage",
    warn: () => {},
  }
}

function toolPayload(res: JsonRpcResponse | null): unknown {
  assert.ok(res, "MCP handler answered")
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const text = result.content?.[0]?.text ?? ""
  return parseMarkedJson(text)
}

describe("SRQ-RAT-219 incident triage projection", () => {
  it("preserves compact default incident list output across CLI and MCP without mutating stored incidents", async () => {
    const store = new MemoryStore()
    await store.init()
    const doneTask = makeTask({
      id: "task:2026-12-20T10-00-00-000Z-fix-timeout",
      title: "Fix cache timeout",
      status: "resolved",
      resolution: "completed",
      closedAt: "2026-12-22T10:00:00.000Z",
    })
    await store.putTask(doneTask)
    const inc = makeIncident({
      id: "inc:2026-12-20-timeout",
      title: "Cache timeout",
      status: "mitigated",
      remediationTaskIds: [doneTask.id],
    })
    await store.putIncident(inc)
    const beforeInc = structuredClone((await store.getIncident(inc.id))?.value)

    // Default CLI omits triage
    const cliPlain = await runCliCapture(["incident", "list", "--project", "rattorney"], store)
    assert.equal(cliPlain.code, 0, cliPlain.err)
    const plainList = parseMarkedJson(cliPlain.out) as Array<Record<string, unknown>>
    assert.equal(plainList.length, 1)
    assert.equal("triage" in plainList[0]!, false)

    // CLI --triage attaches triage
    const cliTriage = await runCliCapture(["incident", "list", "--project", "rattorney", "--triage"], store)
    assert.equal(cliTriage.code, 0, cliTriage.err)
    const triageList = parseMarkedJson(cliTriage.out) as IncidentTriageSummary[]
    assert.equal(triageList.length, 1)
    assert.equal(triageList[0]?.triage.hasRootCause, false)
    assert.deepEqual(triageList[0]?.triage.triageSignals, [
      "all-remediation-tasks-closed",
      "mitigated-without-root-cause",
    ])

    // Default MCP list_incidents omits triage
    const deps = makeMcpDeps(store)
    const mcpPlain = toolPayload(
      await handleRattorneyMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_incidents", arguments: { project: "rattorney" } } },
        deps,
      ),
    ) as Array<Record<string, unknown>>
    assert.equal(mcpPlain.length, 1)
    assert.equal("triage" in mcpPlain[0]!, false)

    // MCP list_incidents({ triage: true }) attaches triage
    const mcpTriage = toolPayload(
      await handleRattorneyMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_incidents", arguments: { project: "rattorney", triage: true } },
        },
        deps,
      ),
    ) as IncidentTriageSummary[]
    assert.equal(mcpTriage.length, 1)
    assert.equal(mcpTriage[0]?.triage.remediationTasks[0]?.status, "resolved")
    assert.equal(mcpTriage[0]?.triage.remediationTasks[0]?.effectiveStatus, "closed")
    assert.deepEqual(mcpTriage[0]?.triage.triageSignals, [
      "all-remediation-tasks-closed",
      "mitigated-without-root-cause",
    ])

    // Stored incident is strictly unchanged
    const afterInc = (await store.getIncident(inc.id))?.value
    assert.deepEqual(afterInc, beforeInc)
  })

  it("emits every deterministic advisory triage signal across all boundary conditions and resolves short task IDs", async () => {
    const store = new MemoryStore()
    await store.init()

    const closedTask = makeTask({
      id: "task:2026-12-20T09-00-00-000Z-closed-remediation",
      title: "Closed remediation",
      status: "dropped",
      resolution: "dropped",
    })
    const openTask = makeTask({
      id: "task:2026-12-20T09-30-00-000Z-open-remediation",
      title: "Still open remediation",
      status: "ongoing",
    })
    const backlogTask = makeTask({
      id: "task:2026-12-20T09-45-00-000Z-backlog-remediation",
      title: "Parked follow-up",
      status: "backlog",
    })
    await Promise.all([store.putTask(closedTask), store.putTask(openTask), store.putTask(backlogTask)])

    const incidents: Incident[] = [
      // 1. Investigating with short task ID pointing to closed task -> all-remediation-tasks-closed
      makeIncident({
        id: "inc-all-closed",
        title: "All closed",
        status: "investigating",
        remediationTaskIds: [deriveShortTaskId(closedTask.id)],
      }),
      // 2. Linked task ID missing -> remediation-task-missing (NOT all-remediation-tasks-closed)
      makeIncident({
        id: "inc-missing-task",
        title: "Missing link",
        status: "open",
        remediationTaskIds: ["task:does-not-exist"],
      }),
      // 3. Open with 0 tasks and >= 168h stale -> no-remediation-tasks-stale
      makeIncident({
        id: "inc-stale-no-tasks",
        title: "Stale unlinked",
        status: "open",
        updatedAt: new Date(NOW_MS - STALE_INCIDENT_WITHOUT_TASKS_MS).toISOString(),
      }),
      // 4. Open with 0 tasks and < 168h -> clean (no stale signal)
      makeIncident({
        id: "inc-fresh-no-tasks",
        title: "Fresh unlinked",
        status: "investigating",
        updatedAt: new Date(NOW_MS - STALE_INCIDENT_WITHOUT_TASKS_MS + 60_000).toISOString(),
      }),
      // 5. Mitigated without rootCause vs with rootCause
      makeIncident({
        id: "inc-mitigated-no-rc",
        title: "Mitigated no RC",
        status: "mitigated",
        rootCause: "   ",
      }),
      makeIncident({
        id: "inc-mitigated-with-rc",
        title: "Mitigated with RC",
        status: "mitigated",
        rootCause: "Missing index on Mango query",
        remediationTaskIds: [openTask.id],
      }),
      // 6. Resolved with open/ongoing task -> resolved-with-open-remediation-tasks
      makeIncident({
        id: "inc-resolved-open-task",
        title: "Resolved too early",
        status: "resolved",
        rootCause: "Fixed",
        resolvedAt: "2026-12-29T12:00:00.000Z",
        remediationTaskIds: [openTask.id],
      }),
      // 7. Resolved with only backlog + closed tasks -> clean
      makeIncident({
        id: "inc-resolved-clean",
        title: "Resolved cleanly",
        status: "resolved",
        rootCause: "Fixed",
        resolvedAt: "2026-12-29T12:00:00.000Z",
        remediationTaskIds: [closedTask.id, backlogTask.id],
      }),
    ]

    const summaries = await buildIncidentTriageSummaries(store, incidents, NOW_MS)
    const byId = new Map(summaries.map((s) => [s.id, s]))

    assert.deepEqual(byId.get("inc-all-closed")?.triage.triageSignals, ["all-remediation-tasks-closed"])
    assert.equal(byId.get("inc-all-closed")?.triage.remediationTasks[0]?.id, closedTask.id)
    assert.equal(byId.get("inc-all-closed")?.triage.remediationTasks[0]?.effectiveStatus, "closed")

    assert.deepEqual(byId.get("inc-missing-task")?.triage.triageSignals, ["remediation-task-missing"])
    assert.equal(byId.get("inc-missing-task")?.triage.remediationTasks[0]?.missing, true)

    assert.deepEqual(byId.get("inc-stale-no-tasks")?.triage.triageSignals, ["no-remediation-tasks-stale"])
    assert.equal(byId.get("inc-stale-no-tasks")?.triage.ageMsSinceUpdate, STALE_INCIDENT_WITHOUT_TASKS_MS)

    assert.deepEqual(byId.get("inc-fresh-no-tasks")?.triage.triageSignals, [])

    assert.equal(byId.get("inc-mitigated-no-rc")?.triage.hasRootCause, false)
    assert.deepEqual(byId.get("inc-mitigated-no-rc")?.triage.triageSignals, ["mitigated-without-root-cause"])

    assert.equal(byId.get("inc-mitigated-with-rc")?.triage.hasRootCause, true)
    assert.deepEqual(byId.get("inc-mitigated-with-rc")?.triage.triageSignals, [])

    assert.deepEqual(byId.get("inc-resolved-open-task")?.triage.triageSignals, [
      "resolved-with-open-remediation-tasks",
    ])
    assert.deepEqual(byId.get("inc-resolved-clean")?.triage.triageSignals, [])
  })

  it("fails open with task-lookup-unavailable when task store lookup throws while keeping non-task signals", async () => {
    const store = new MemoryStore()
    await store.init()
    const failingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listTasks: async () => {
        throw new Error("remote board unreachable")
      },
    }) as MemoryStore

    const inc = makeIncident({
      id: "inc-fail-open",
      title: "Mitigated incident during board outage",
      status: "mitigated",
      remediationTaskIds: ["task:2026-12-20T10-00-00-000Z-any"],
    })

    const summaries = await buildIncidentTriageSummaries(failingStore, [inc], NOW_MS)
    assert.equal(summaries.length, 1)
    assert.deepEqual(summaries[0]?.triage.triageSignals, [
      "task-lookup-unavailable",
      "mitigated-without-root-cause",
    ])
    assert.equal(summaries[0]?.triage.remediationTasks[0]?.missing, false)

    // Direct helper check for taskLookupFailed
    const direct = buildIncidentTriageInfo({
      incident: inc,
      tasksById: new Map(),
      nowMs: NOW_MS,
      taskLookupFailed: true,
    })
    assert.deepEqual(direct.triageSignals, ["task-lookup-unavailable", "mitigated-without-root-cause"])
  })
})
