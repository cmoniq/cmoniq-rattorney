import test from "node:test"
import assert from "node:assert/strict"
import {
  activeProjectReasonsOf,
  activeProjectsOf,
  buildMaintenanceTaskInput,
  evaluateMaintenanceEligibility,
  lastMaintenancePassAt,
  maintenancePassesOf,
  openMaintenanceTasksOf,
  MAINTENANCE_CHAIN,
  type MaintenanceFacts,
} from "../src/core/project-maintenance.js"
import type { MessageRecord, RequestEntry } from "../src/core/model.js"
import type { Task, TaskClaim, TaskStatus } from "../src/core/work-model.js"

/**
 * The facts of a task: only the fields the rules of the maintenance read.
 */
function task(fields: {
  id?: string
  project?: string
  status?: TaskStatus
  chain?: string
  claim?: TaskClaim
}): Task {
  return {
    id: fields.id ?? "task:2026-12-13_demo",
    schemaVersion: 1,
    type: "task",
    title: "a task",
    status: fields.status ?? "open",
    project: fields.project ?? "demo",
    ...(fields.chain ? { chain: fields.chain } : {}),
    ...(fields.claim ? { claim: fields.claim } : {}),
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-12-13T10:00:00.000Z",
    updatedAt: "2026-12-13T10:00:00.000Z",
  }
}

/** The claim of a session that holds a task - the lease is alive until the moment. */
function claim(session: string, until: string): TaskClaim {
  return {
    sessionId: session,
    attempt: 1,
    claimedAt: "2026-12-13T10:00:00.000Z",
    leaseExpiresAt: until,
  }
}

/** The record of a session with one request - the request that is still open. */
function record(request: Partial<RequestEntry>): MessageRecord {
  return {
    id: "msg:2026-12-13_demo",
    schemaVersion: 1,
    type: "message",
    session: "ses_demo",
    received: "2026-12-13T10:00:00.000Z",
    stamp: "2026-12-13T10-00-00-000Z",
    state: "working",
    prompt: "do the work",
    requests: [{ id: "req:1", state: "open", ...request }],
    updatedAt: "2026-12-13T10:00:00.000Z",
  }
}

/** The facts of a project that may be maintained. */
function facts(fields: Partial<MaintenanceFacts> & { project: string }): MaintenanceFacts {
  return {
    root: "/workspace/demo",
    checkout: true,
    commitsSince: 3,
    openMaintenanceTasks: 0,
    active: false,
    ...fields,
  }
}

const NOW = Date.parse("2026-12-13T12:00:00.000Z")

test("a live claim on an open task holds its project", () => {
  const active = activeProjectsOf(
    [task({ project: "demo", claim: claim("ses_1", "2026-12-13T12:30:00.000Z") })],
    [],
    NOW,
  )
  assert.deepEqual([...active], ["demo"])
})

test("a claim whose lease ran out holds nobody", () => {
  const active = activeProjectsOf(
    [task({ project: "demo", claim: claim("ses_1", "2026-12-13T11:30:00.000Z") })],
    [],
    NOW,
  )
  assert.equal(active.size, 0)
})

test("the claim of a closed task holds nobody - the work is done", () => {
  const active = activeProjectsOf(
    [task({ project: "demo", status: "resolved", claim: claim("ses_1", "2026-12-13T12:30:00.000Z") })],
    [],
    NOW,
  )
  assert.equal(active.size, 0)
})

test("an open request that names a task holds the project of the task", () => {
  const active = activeProjectsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo" })],
    [record({ reading: { taskId: "task:2026-12-13_demo" } })],
    NOW,
  )
  assert.deepEqual([...active], ["demo"])
})

test("a request that is decided holds nobody", () => {
  const active = activeProjectsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo" })],
    [
      record({
        reading: { taskId: "task:2026-12-13_demo" },
        decision: { kind: "accepted", at: "2026-12-13T11:00:00.000Z" },
      }),
    ],
    NOW,
  )
  assert.equal(active.size, 0)
})

test("an open request without a task holds nobody", () => {
  const active = activeProjectsOf([], [record({})], NOW)
  assert.equal(active.size, 0)
})

test("an open request untouched past the activity window holds nobody", () => {
  const staleRecord: MessageRecord = {
    ...record({ reading: { taskId: "task:2026-12-13_demo" } }),
    received: "2026-12-13T05:00:00.000Z",
    updatedAt: "2026-12-13T05:00:00.000Z",
  }
  const active = activeProjectsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo" })],
    [staleRecord],
    NOW,
  )
  assert.equal(active.size, 0)
})

test("an open request naming a closed task holds nobody", () => {
  const active = activeProjectsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo", status: "resolved" })],
    [record({ reading: { taskId: "task:2026-12-13_demo" } })],
    NOW,
  )
  assert.equal(active.size, 0)
})

test("custom requestActivityWindowMs bounds request liveness", () => {
  const active = activeProjectsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo" })],
    [record({ reading: { taskId: "task:2026-12-13_demo" } })],
    NOW,
    60 * 60 * 1000,
  )
  assert.equal(active.size, 0)
})

test("activeProjectReasonsOf names the claim or open request holding a project", () => {
  const byClaim = activeProjectReasonsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo", claim: claim("ses_1", "2026-12-13T12:30:00.000Z") })],
    [],
    NOW,
  )
  assert.equal(byClaim.get("demo"), "claim on task:2026-12-13_demo by ses_1")

  const byRequest = activeProjectReasonsOf(
    [task({ id: "task:2026-12-13_demo", project: "demo" })],
    [record({ reading: { taskId: "task:2026-12-13_demo" } })],
    NOW,
  )
  assert.equal(byRequest.get("demo"), "open request req:1 by ses_demo")
})

test("an idle project with commits and no open maintenance task is eligible", () => {
  const verdicts = evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 4 })])
  assert.equal(verdicts.length, 1)
  assert.equal(verdicts[0].eligible, true)
  assert.equal(verdicts[0].refusal, undefined)
})

test("an open maintenance task holds the project - a second pass would be a duplicate", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", commitsSince: 4, openMaintenanceTasks: 1 }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "open-task")
})

test("a project that has not changed since its last pass is not eligible", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", commitsSince: 0, lastPassAt: "2026-12-01T10:00:00.000Z" }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "no-changes")
})

test("a project that was never maintained counts every commit of its history", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", commitsSince: 12, lastPassAt: undefined }),
  ])
  assert.equal(verdicts[0].eligible, true)
  assert.equal(verdicts[0].lastPassAt, undefined)
})

test("a project that was never maintained and has no commit is not eligible", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", commitsSince: 0, lastPassAt: undefined }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "no-changes")
})

test("a project that is worked on is held back before every other rule", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", active: true, openMaintenanceTasks: 2, commitsSince: 0 }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "active")
})

test("a project whose manifest names no root is not eligible", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", root: undefined, checkout: false }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "no-root")
})

test("a project whose root is no checkout of git is not eligible", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "demo", checkout: false, commitsSince: 0 }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "no-checkout")
})

test("a project in a separate git repository outside the workspace repository is not eligible", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "board", checkout: true, externalRepo: true, commitsSince: 0 }),
  ])
  assert.equal(verdicts[0].eligible, false)
  assert.equal(verdicts[0].refusal, "external-repo")
  assert.match(verdicts[0].reason, /separate git repository/)
})

test("the order of the verdicts is the order of the plan: eligible first, the most changed first", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "small", commitsSince: 1 }),
    facts({ project: "idle", commitsSince: 0, lastPassAt: "2026-12-01T10:00:00.000Z" }),
    facts({ project: "big", commitsSince: 9 }),
    facts({ project: "medium", commitsSince: 4 }),
  ])
  assert.deepEqual(
    verdicts.map((verdict) => verdict.project),
    ["big", "medium", "small", "idle"],
  )
})

test("the order breaks a tie of the same number of commits by the id", () => {
  const verdicts = evaluateMaintenanceEligibility([
    facts({ project: "beta", commitsSince: 4 }),
    facts({ project: "alpha", commitsSince: 4 }),
  ])
  assert.deepEqual(
    verdicts.map((verdict) => verdict.project),
    ["alpha", "beta"],
  )
})

test("the spec of the maintenance task names the project, the chain and the marking", () => {
  const input = buildMaintenanceTaskInput({
    project: "demo",
    root: "08_devOps_projects/demo",
    commitsSince: 2,
    commits: ["[FEAT] <demo>: the first change", "[FIX] <demo>: the second change"],
    model: "minimax-m3.1-flash",
    roomEstimate: 0.05,
  })
  assert.equal(input.project, "demo")
  assert.equal(input.title, "maintenance: demo")
  assert.equal(input.chain, MAINTENANCE_CHAIN)
  assert.equal(input.model, "minimax-m3.1-flash")
  assert.equal(input.roomEstimate, 0.05)
  assert.ok(input.check.includes("demo"))
  assert.ok(input.body.includes("the first change"))
  assert.ok(input.body.includes("the second change"))
  assert.ok(input.body.includes("commits since the last pass: 2"))
})

test("the title of a maintenance task stays inside the limit of the titles", () => {
  const input = buildMaintenanceTaskInput({
    project: "a-project-with-a-very-long-name-that-does-not-fit-into-a-title",
    commitsSince: 1,
    model: "minimax-m3.1-flash",
    roomEstimate: 0.05,
  })
  assert.ok(input.title.length <= 65)
})

test("the passes of a project are the tasks of its maintenance chain", () => {
  const tasks = [
    task({ id: "task:1", project: "demo", chain: MAINTENANCE_CHAIN }),
    task({ id: "task:2", project: "demo", chain: "work" }),
    task({ id: "task:3", project: "other", chain: MAINTENANCE_CHAIN }),
  ]
  assert.deepEqual(
    maintenancePassesOf(tasks, "demo").map((pass) => pass.id),
    ["task:1"],
  )
})

test("the last pass of a project is the moment its closed pass ended", () => {
  const tasks = [
    { ...task({ id: "task:1", project: "demo", chain: MAINTENANCE_CHAIN }), status: "resolved" as TaskStatus, closedAt: "2026-12-01T10:00:00.000Z" },
    { ...task({ id: "task:2", project: "demo", chain: MAINTENANCE_CHAIN }), status: "resolved" as TaskStatus, closedAt: "2026-12-05T10:00:00.000Z" },
    task({ id: "task:3", project: "demo", chain: MAINTENANCE_CHAIN }),
  ]
  assert.equal(lastMaintenancePassAt(tasks, "demo"), "2026-12-05T10:00:00.000Z")
  assert.equal(lastMaintenancePassAt([], "demo"), undefined)
})

test("the open passes of a project are the ones that wait for their task", () => {
  const tasks = [
    task({ id: "task:1", project: "demo", chain: MAINTENANCE_CHAIN }),
    task({ id: "task:2", project: "demo", chain: MAINTENANCE_CHAIN, status: "ongoing" }),
    { ...task({ id: "task:3", project: "demo", chain: MAINTENANCE_CHAIN }), status: "resolved" as TaskStatus },
  ]
  assert.equal(openMaintenanceTasksOf(tasks, "demo"), 2)
  assert.equal(openMaintenanceTasksOf([], "demo"), 0)
})
