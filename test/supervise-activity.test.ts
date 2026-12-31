import assert from "node:assert/strict"
import { test } from "node:test"
import type { MessageRecord } from "../src/core/model.js"
import { activeProjectsOf } from "../src/core/project-maintenance.js"
import { buildSuperviseActiveProjects, buildSuperviseOverview, buildSuperviseTasks } from "../src/core/supervise-view.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { WorkEngine } from "../src/core/work-engine.js"
import type { Task } from "../src/core/work-model.js"
import { startRattorneyHttpServer } from "../src/adapters/http-server.js"
import { MemoryStore } from "../src/store/memory.js"
import { StoreUnavailableError, type Store, type TaskFilter } from "../src/store/types.js"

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

test("supervision views push excludeChains and claimedOnly down to the store instead of scanning audit-plans", async () => {
  const inner = new MemoryStore()
  const open = await createTask(inner, "rattorney")
  const claimed = await createTask(inner, "board", { status: "ongoing", claim: claimOf("ses_claimed") })
  await createTask(inner, "audit", { chain: "audit-plans" })
  await inner.putMessage(messageOf("ses_ref", { taskId: deriveShortTaskId(open.id) }))

  const seenFilters: Array<TaskFilter | undefined> = []
  let listTaskIdsCalls = 0
  const spy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "listTasks") {
        return (filter?: TaskFilter) => {
          seenFilters.push(filter)
          return target.listTasks(filter)
        }
      }
      if (prop === "listTaskIds") {
        return () => {
          listTaskIdsCalls += 1
          return target.listTaskIds()
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as Store

  const readyView = await buildSuperviseTasks(spy, { readyOnly: true, now: NOW })
  assert.deepEqual(readyView.tasks.map((t) => t.id), [open.id])
  assert.ok(
    seenFilters.some((f) => f?.excludeChains?.includes("audit-plans")),
    `expected readyOnly query to push excludeChains=['audit-plans'], got ${JSON.stringify(seenFilters)}`,
  )

  seenFilters.length = 0
  const listView = await buildSuperviseTasks(spy, { now: NOW })
  assert.deepEqual(listView.tasks.map((t) => t.id).sort(), [claimed.id, open.id].sort())
  assert.ok(
    seenFilters.some((f) => f?.excludeChains?.includes("audit-plans")),
    `expected default tasks query to push excludeChains=['audit-plans'], got ${JSON.stringify(seenFilters)}`,
  )

  seenFilters.length = 0
  listTaskIdsCalls = 0
  const activeView = await buildSuperviseActiveProjects(spy, NOW)
  assert.deepEqual(activeView.projects.map((p) => p.project), ["board", "rattorney"])
  assert.equal(listTaskIdsCalls, 1)
  assert.deepEqual(seenFilters[0], { statuses: ["open", "ongoing"], claimedOnly: true })
  assert.deepEqual(seenFilters[1], { ids: [open.id] })
})

test("http-server logs unhandled store errors via warn and maps StoreUnavailableError to HTTP 503", async () => {
  const inner = new MemoryStore()
  const warnings: string[] = []
  let failKind: "unavailable" | "internal" = "unavailable"
  const failingStore = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "listTasks") {
        return async () => {
          if (failKind === "unavailable") {
            throw new StoreUnavailableError("CouchDB unreachable at http://couchdb:5984: This operation was aborted")
          }
          throw new Error("unexpected boom")
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as Store

  const server = await startRattorneyHttpServer({
    store: failingStore,
    token: "full-key-of-the-activity-test",
    superviseReadToken: SUP_READ_KEY,
    host: "127.0.0.1",
    port: 0,
    warn: (msg) => warnings.push(msg),
  })
  try {
    const res503 = await fetch(`${server.url}/supervise/tasks`, { headers: { Authorization: `Bearer ${SUP_READ_KEY}` } })
    assert.equal(res503.status, 503)
    const body503 = (await res503.json()) as { error: { kind: string; message: string } }
    assert.equal(body503.error.kind, "unavailable")
    assert.ok(warnings.some((w) => w.includes("/supervise/tasks") && w.includes("HTTP 503")))

    failKind = "internal"
    const res500 = await fetch(`${server.url}/supervise/tasks`, { headers: { Authorization: `Bearer ${SUP_READ_KEY}` } })
    assert.equal(res500.status, 500)
    const body500 = (await res500.json()) as { error: { kind: string; message: string } }
    assert.equal(body500.error.kind, "internal")
    assert.ok(warnings.some((w) => w.includes("/supervise/tasks") && w.includes("HTTP 500") && w.includes("unexpected boom")))
  } finally {
    await server.close()
  }
})
