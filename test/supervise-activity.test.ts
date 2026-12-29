import assert from "node:assert/strict"
import { test } from "node:test"
import type { MessageRecord } from "../src/core/model.js"
import { activeProjectsOf } from "../src/core/project-maintenance.js"
import { buildSuperviseActiveProjects, buildSuperviseOverview } from "../src/core/supervise-view.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { WorkEngine } from "../src/core/work-engine.js"
import type { Task } from "../src/core/work-model.js"
import { startRattorneyHttpServer } from "../src/adapters/http-server.js"
import { MemoryStore } from "../src/store/memory.js"

/**
 * Which projects and which tasks the supervision view shows (`SRQ-RAT-200`).
 *
 * A supervisor starts work in every project that the view calls free, so a session that the
 * view leaves out is a session whose work gets disturbed.
 */

const NOW = new Date("2026-12-29T00:00:00.000Z")
const HOUR = 60 * 60 * 1000
const SUP_READ_KEY = "supervise-read-key-of-the-activity-test"

function messageOf(session: string, reading: Record<string, unknown>, ageHours = 0): MessageRecord {
  const at = new Date(NOW.getTime() - ageHours * HOUR).toISOString()
  return {
    id: `msg:${at}:${session}`,
    schemaVersion: 2,
    type: "message",
    session,
    branch: `session/${session}`,
    prompt: "SECRET prompt",
    received: at,
    stamp: at,
    updatedAt: at,
    state: "working",
    requests: [{ id: `${at}_r1`, state: "open", reading }],
  } as unknown as MessageRecord
}

async function createTask(store: MemoryStore, project: string, change: Partial<Task> = {}): Promise<Task> {
  const created = await new WorkEngine(store).createTask({ project, title: `Task of ${project}`, body: "Body." })
  assert.equal(created.ok, true)
  const stored = await store.getTask(created.value!.id)
  const task = { ...stored!.value, ...change }
  await store.putTask(task)
  return task
}

function claimOf(sessionId: string): Task["claim"] {
  return {
    sessionId,
    claimedAt: NOW.toISOString(),
    leaseExpiresAt: new Date(NOW.getTime() + HOUR).toISOString(),
    attempt: 1,
  }
}

test("a request that names its task by the short id holds the project, for the view and for the project lock", async () => {
  const store = new MemoryStore()
  const task = await createTask(store, "rattorney")
  const message = messageOf("ses_short", { taskId: deriveShortTaskId(task.id) })
  await store.putMessage(message)

  const view = await buildSuperviseActiveProjects(store, NOW)
  assert.deepEqual(view.projects.map((p) => p.project), ["rattorney"])
  assert.equal(view.projects[0].activeSessions[0].session, "ses_short")
  assert.deepEqual([...activeProjectsOf([task], [message], NOW.getTime())], ["rattorney"])
})

test("a working session without a known project is listed instead of left out", async () => {
  const store = new MemoryStore()
  await store.putMessage(messageOf("ses_unknown", { title: "SECRET title", "requested-action": "SECRET action" }))

  const view = await buildSuperviseActiveProjects(store, NOW)
  assert.deepEqual(view.projects, [])
  assert.deepEqual(view.unassignedSessions.map((s) => s.session), ["ses_unknown"])
  const overview = await buildSuperviseOverview(store, NOW)
  assert.deepEqual(overview.unassignedSessions, view.unassignedSessions)
  assert.ok(!JSON.stringify(overview).includes("SECRET"), "no text of a message leaves the service")
})

test("an old request and the claim of a closed task hold no project", async () => {
  const store = new MemoryStore()
  await createTask(store, "closed-claim", { status: "resolved", claim: claimOf("ses_done") })
  await createTask(store, "live-claim", { status: "ongoing", claim: claimOf("ses_live") })
  const refs = (project: string) => ({ requirements: [{ project, srqs: ["SRQ-RAT-200"] }] })
  await store.putMessage(messageOf("ses_old", refs("old-request"), 5))
  await store.putMessage(messageOf("ses_recent", refs("recent-request"), 3))

  const view = await buildSuperviseActiveProjects(store, NOW)
  assert.deepEqual(view.projects.map((p) => p.project), ["live-claim", "recent-request"])
  assert.deepEqual(view.unassignedSessions, [])
})

test("the task list holds the unfinished work, and closed or audit tasks only on request", async () => {
  const store = new MemoryStore()
  const open = await createTask(store, "a")
  const old = await createTask(store, "b", { status: "resolved", updatedAt: "2026-12-20T00:00:00.000Z" })
  const fresh = await createTask(store, "c", { status: "resolved", updatedAt: "2026-12-28T20:30:00.000Z" })
  const audit = await createTask(store, "d", { chain: "audit-plans" })
  const server = await startRattorneyHttpServer({
    store,
    token: "full-key-of-the-activity-test",
    superviseReadToken: SUP_READ_KEY,
    host: "127.0.0.1",
    port: 0,
  })
  const ids = async (query: string): Promise<string[]> => {
    const res = await fetch(`${server.url}/supervise/tasks${query}`, { headers: { Authorization: `Bearer ${SUP_READ_KEY}` } })
    assert.equal(res.status, 200, query)
    return ((await res.json()) as { tasks: Task[] }).tasks.map((t) => t.id).sort()
  }
  try {
    assert.deepEqual(await ids(""), [open.id])
    assert.deepEqual(await ids("?ready=1"), [open.id])
    assert.deepEqual(await ids("?chain=audit-plans"), [audit.id])
    assert.deepEqual(await ids("?status=resolved"), [old.id, fresh.id].sort())
    assert.deepEqual(await ids("?status=resolved&since=2026-12-28T20:00:00.000Z"), [fresh.id])
    assert.deepEqual((await buildSuperviseOverview(store, NOW)).tasks.map((t) => t.id), [open.id])
    const bad = await fetch(`${server.url}/supervise/tasks?since=yesterday`, { headers: { Authorization: `Bearer ${SUP_READ_KEY}` } })
    assert.equal(bad.status, 400)
  } finally {
    await server.close()
  }
})
