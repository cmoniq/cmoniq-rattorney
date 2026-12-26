import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import {
  buildTaskAnalytics,
  extractTaskStatusTransitions,
  type TaskAnalyticsResponse,
} from "../src/ui/task-analytics.js"
import type { Task } from "../src/core/work-model.js"

async function seedTransitionTasks() {
  const store = new MemoryStore()
  await store.init()
  const engine = new WorkEngine(store, undefined, {
    readCatalog: () => ({
      abilities: ["domain:general-development", "domain:requirements-engineering"],
      focusProfiles: {},
    }),
  })
  const t0 = new Date("2026-12-20T08:00:00.000Z")
  const t1 = new Date("2026-12-20T10:00:00.000Z")
  const t2 = new Date("2026-12-21T09:00:00.000Z")
  const t3 = new Date("2026-12-21T12:00:00.000Z")
  const t4 = new Date("2026-12-22T14:00:00.000Z")
  const t5 = new Date("2026-12-22T16:00:00.000Z")

  // Task 1: open -> ongoing -> open (release) -> blocked -> open -> ongoing -> resolved (high churn!)
  const churned = await engine.createTask({
    project: "rattorney",
    title: "Churned migration task",
    status: "open",
    chain: "ui-v2",
    verification: [{ check: "Passes smoke" }],
    body: "Exercises multiple transitions.",
    now: t0,
  })
  assert.equal(churned.ok, true)
  const taskId = churned.value!.id

  await engine.claimTask({ taskId, sessionId: "ses_a", now: t1 })
  await engine.releaseTask({ taskId, sessionId: "ses_a", force: true, now: t2 })
  await engine.updateTask(taskId, { status: "blocked" }, { now: t3 })
  await engine.updateTask(taskId, { status: "open" }, { now: t4 })
  await engine.claimTask({ taskId, sessionId: "ses_b", now: new Date(t4.getTime() + 30 * 60 * 1000) })
  await engine.updateVerification({
    taskId,
    index: 1,
    status: "passed",
    sessionId: "ses_b",
    now: new Date(t5.getTime() - 10 * 60 * 1000),
  })
  const closedRes = await engine.closeTask({
    taskId,
    resolution: "completed",
    sessionId: "ses_b",
    now: t5,
  })
  assert.equal(closedRes.ok, true)

  // Task 2: declined in another project
  const declined = await engine.createTask({
    project: "wotter",
    title: "Declined experiment",
    status: "open",
    now: t2,
  })
  assert.equal(declined.ok, true)
  await engine.closeTask({
    taskId: declined.value!.id,
    resolution: "declined",
    force: true,
    now: t4,
  })

  // Task 3: audit-plans task (excluded by default)
  const audit = await engine.createTask({
    project: "rattorney",
    title: "Audit SRQ-RAT-014",
    status: "open",
    chain: "audit-plans",
    taskFocus: [{ label: "Audit", abilities: ["domain:requirements-engineering"] }],
    now: t2,
  })
  assert.equal(audit.ok, true)
  await engine.closeTask({
    taskId: audit.value!.id,
    resolution: "completed",
    force: true,
    now: t4,
  })

  // Task 4: legacy closed task without versions[] (inferred fallback)
  const legacyTask: Task = {
    schemaVersion: 1,
    id: "task:2026-12-19T08-00-00-000Z:legacy01",
    type: "task",
    project: "reqcoon",
    title: "Legacy resolved task",
    status: "resolved",
    resolution: "completed",
    body: "Created before versions array existed.",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    createdAt: "2026-12-19T08:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
    closedAt: "2026-12-19T12:00:00.000Z",
  }
  await store.putTask(legacyTask)

  return {
    store,
    nowMs: new Date("2026-12-26T04:00:00.000Z").getTime(),
    churnedId: taskId,
    declinedId: declined.value!.id,
    auditId: audit.value!.id,
    legacyTask,
  }
}

describe("rattorney UI status-change analytics", () => {
  it("extracts recorded transitions from versions[] and infers pre-history closures transparently", async () => {
    const { store, nowMs, churnedId, legacyTask } = await seedTransitionTasks()
    const allTasks = (await store.listTasks()).map((doc) => doc.value)

    const churnedTask = allTasks.find((t) => t.id === churnedId)!
    const recorded = extractTaskStatusTransitions(churnedTask)
    assert.deepEqual(
      recorded.map((tr) => `${tr.from}->${tr.to}`),
      [
        "open->ongoing",
        "ongoing->open",
        "open->blocked",
        "blocked->open",
        "open->ongoing",
        "ongoing->resolved",
      ],
    )
    assert.equal(recorded.every((tr) => tr.inferred === false), true)

    const inferred = extractTaskStatusTransitions(legacyTask)
    assert.equal(inferred.length, 1)
    assert.equal(inferred[0]?.from, "open")
    assert.equal(inferred[0]?.to, "resolved")
    assert.equal(inferred[0]?.inferred, true)

    const analytics = buildTaskAnalytics(allTasks, { days: 14 }, nowMs)
    assert.equal(analytics.readOnly, true)
    assert.equal(analytics.includeAuditPlans, false)
    assert.equal(analytics.tasksAnalyzed, 3)
    assert.equal(analytics.recordedTransitions, 7)
    assert.equal(analytics.inferredTransitions, 1)
    assert.equal(analytics.totalTransitions, 8)
    assert.equal(analytics.blockStats.totalBlockTransitions, 1)
    assert.equal(analytics.blockStats.unblockedCount, 1)
    assert.equal(analytics.blockStats.releasedToOpenCount, 1)
    assert.equal(analytics.churn[0]?.taskId, churnedId)
    assert.equal(analytics.churn[0]?.transitions, 6)
    assert.equal(analytics.churn[0]?.blockCount, 1)
    assert.equal(analytics.churn[0]?.releaseCount, 1)
    // Cycle time: legacy 4h + churned 56h -> median 30h, avg 30h
    assert.equal(analytics.cycleTime.sampleCount, 2)
    assert.equal(analytics.cycleTime.medianHours, 30)
    assert.equal(analytics.cycleTime.avgHours, 30)
    assert.equal(analytics.daily.length, 14)

    const withAudits = buildTaskAnalytics(allTasks, { days: 14, includeAuditPlans: true }, nowMs)
    assert.equal(withAudits.tasksAnalyzed, 4)
    assert.equal(withAudits.totalTransitions, 9)
  })

  it("serves GET /api/analytics with project/days filters and rejects invalid days or mutations", async () => {
    const { store, nowMs, churnedId } = await seedTransitionTasks()
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => nowMs,
    })

    try {
      const res = await fetch(`${server.url}api/analytics?days=14&project=rattorney`)
      assert.equal(res.status, 200)
      const payload = (await res.json()) as TaskAnalyticsResponse
      assert.equal(payload.readOnly, true)
      assert.equal(payload.days, 14)
      assert.equal(payload.tasksAnalyzed, 1)
      assert.equal(payload.churn[0]?.taskId, churnedId)
      assert.equal(payload.recentTransitions[0]?.to, "resolved")

      const allRes = await fetch(`${server.url}api/analytics?days=all`)
      assert.equal(allRes.status, 200)
      const allPayload = (await allRes.json()) as TaskAnalyticsResponse
      assert.equal(allPayload.days, "all")
      assert.equal(allPayload.totalTransitions, 8)

      const badDays = await fetch(`${server.url}api/analytics?days=0`)
      assert.equal(badDays.status, 400)

      const postRes = await fetch(`${server.url}api/analytics`, { method: "POST" })
      assert.equal(postRes.status, 405)
      assert.equal(postRes.headers.get("allow"), "GET, HEAD")
    } finally {
      await server.close()
    }
  })
})
