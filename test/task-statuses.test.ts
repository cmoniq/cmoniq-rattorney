import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MemoryStore } from "../src/store/memory.js"
import { SqliteStore } from "../src/store/sqlite/sqlite-store.js"
import { WorkEngine } from "../src/core/work-engine.js"
import {
  ALL_TASK_STATUSES,
  TERMINAL_STATUSES,
  UNFINISHED_STATUSES,
  type Task,
  type TaskStatus,
} from "../src/core/work-model.js"

const AT = new Date("2026-12-19T10:00:00.000Z")

test("backlog tasks can be created and updated, stay out of ready list, and refuse claims", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const created = await engine.createTask({
    id: "task:backlog-1",
    title: "Parked idea",
    project: "rattorney",
    status: "backlog",
    now: AT,
  })
  assert.equal(created.ok, true)
  assert.equal(created.value?.status, "backlog")
  assert.equal(UNFINISHED_STATUSES.includes("backlog"), true)
  assert.equal(ALL_TASK_STATUSES.includes("backlog"), true)

  const ready = await engine.listReadyTasks({ now: AT })
  assert.deepEqual(ready, [])

  const claim = await engine.claimTask({ taskId: "task:backlog-1", sessionId: "ses_1", now: AT })
  assert.equal(claim.ok, false)
  assert.equal(claim.reason, "blocked")

  // Moving backlog -> open makes it ready and claimable.
  const promoted = await engine.updateTask("task:backlog-1", { status: "open" }, { now: AT })
  assert.equal(promoted.ok, true)
  assert.equal(promoted.value?.status, "open")

  const readyAfter = await engine.listReadyTasks({ now: AT })
  assert.deepEqual(readyAfter.map((t) => t.id), ["task:backlog-1"])

  const demoted = await engine.updateTask("task:backlog-1", { status: "backlog" }, { now: AT })
  assert.equal(demoted.ok, true)
  assert.equal(demoted.value?.status, "backlog")
})

test("blocked tasks refuse claims (including zombie re-claims after block + release) until moved to open", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:blocked-1",
    title: "Stalled batch work",
    project: "rattorney",
    status: "open",
    now: AT,
  })

  // Claim attempt 1, then block and release (exact Taskybara handoff sequence).
  const firstClaim = await engine.claimTask({ taskId: "task:blocked-1", sessionId: "ses_batch_1", now: AT })
  assert.equal(firstClaim.ok, true)
  assert.equal(firstClaim.value?.claim?.attempt, 1)

  const blocked = await engine.updateTask("task:blocked-1", { status: "blocked" }, { sessionId: "ses_batch_1", now: AT })
  assert.equal(blocked.ok, true)
  assert.equal(blocked.value?.status, "blocked")

  const released = await engine.releaseTask({ taskId: "task:blocked-1", sessionId: "ses_batch_1", now: AT })
  assert.equal(released.ok, true)
  assert.equal(released.value?.status, "blocked")

  // Neither the same surviving session nor another session may re-claim a blocked task.
  const zombieReclaim = await engine.claimTask({
    taskId: "task:blocked-1",
    sessionId: "ses_batch_1",
    now: new Date(AT.getTime() + 60_000),
  })
  assert.equal(zombieReclaim.ok, false)
  assert.equal(zombieReclaim.reason, "blocked")
  assert.match(zombieReclaim.detail ?? "", /move it to open first/i)

  const otherClaim = await engine.claimTask({
    taskId: "task:blocked-1",
    sessionId: "ses_other",
    now: new Date(AT.getTime() + 60_000),
  })
  assert.equal(otherClaim.ok, false)
  assert.equal(otherClaim.reason, "blocked")

  const afterRefusals = await engine.getTask("task:blocked-1")
  assert.equal(afterRefusals?.status, "blocked")
  assert.equal(afterRefusals?.claim?.attempt, 1)

  // Moving blocked -> open restores claimability and increments attempt.
  const reopened = await engine.updateTask("task:blocked-1", { status: "open" }, { now: AT })
  assert.equal(reopened.ok, true)

  const reclaimed = await engine.claimTask({
    taskId: "task:blocked-1",
    sessionId: "ses_resume",
    now: new Date(AT.getTime() + 120_000),
  })
  assert.equal(reclaimed.ok, true)
  assert.equal(reclaimed.value?.status, "ongoing")
  assert.equal(reclaimed.value?.claim?.attempt, 2)
})

test("closeTask maps completed->resolved, dropped->dropped, declined->declined, superseded->superseded", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const cases = [
    { id: "task:res", resolution: "completed" as const, expected: "resolved" as const },
    { id: "task:drp", resolution: "dropped" as const, expected: "dropped" as const },
    { id: "task:dec", resolution: "declined" as const, expected: "declined" as const },
    { id: "task:sup", resolution: "superseded" as const, expected: "superseded" as const },
  ]

  for (const c of cases) {
    await engine.createTask({
      id: c.id,
      title: c.id,
      project: "rattorney",
      verification: c.resolution === "completed" ? [] : [{ check: "skipped on non-completed" }],
      now: AT,
    })
    const closed = await engine.closeTask({
      taskId: c.id,
      resolution: c.resolution,
      sessionId: "ses_1",
      now: AT,
    })
    assert.equal(closed.ok, true, `${c.id} should close`)
    assert.equal(closed.value?.status, c.expected)
    assert.equal(closed.value?.resolution, c.resolution)

    // Claiming any terminal status is refused.
    const claim = await engine.claimTask({ taskId: c.id, sessionId: "ses_2", now: AT })
    assert.equal(claim.ok, false)
    assert.equal(claim.reason, "closed")
  }
})

test("only resolved predecessors unblock blockedBy dependents; dropped, declined, and superseded do not", async () => {
  const engine = new WorkEngine(new MemoryStore())

  for (const [predId, depId, resolution, shouldUnblock] of [
    ["task:p-res", "task:d-res", "completed", true],
    ["task:p-drp", "task:d-drp", "dropped", false],
    ["task:p-dec", "task:d-dec", "declined", false],
    ["task:p-sup", "task:d-sup", "superseded", false],
  ] as const) {
    await engine.createTask({ id: predId, title: predId, project: "rattorney", now: AT })
    await engine.createTask({
      id: depId,
      title: depId,
      project: "rattorney",
      blockedBy: [predId],
      now: AT,
    })
    const closed = await engine.closeTask({ taskId: predId, resolution, now: AT })
    assert.equal(closed.ok, true)

    const ready = await engine.listReadyTasks({ now: AT })
    assert.equal(
      ready.some((t) => t.id === depId),
      shouldUnblock,
      `${depId} ready=${shouldUnblock} after ${resolution}`,
    )
  }
})

test("createTask and updateTask refuse every terminal status", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:live", title: "Live", project: "rattorney", now: AT })

  for (const status of TERMINAL_STATUSES) {
    const created = await engine.createTask({
      id: `task:bad-${status}`,
      title: "Bad",
      project: "rattorney",
      status,
      now: AT,
    })
    assert.equal(created.ok, false)
    assert.equal(created.reason, "invalid-target")

    const updated = await engine.updateTask("task:live", { status }, { now: AT })
    assert.equal(updated.ok, false)
    assert.equal(updated.reason, "invalid-target")
  }
})

test("migrate_closed_task_status rewrites legacy closed tasks to resolved or superseded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-migrate-status-"))
  try {
    const dbPath = join(dir, "tasks.sqlite")
    const store = new SqliteStore({ path: dbPath })

    const makeLegacyTask = (id: string, status: string, resolution?: string): Task => ({
      id,
      schemaVersion: 1,
      type: "task",
      title: id,
      status: status as TaskStatus,
      project: "rattorney",
      blockedBy: [],
      verification: [],
      notes: [],
      commits: [],
      requestIds: [],
      body: "",
      createdAt: AT.toISOString(),
      updatedAt: AT.toISOString(),
      ...(resolution ? { resolution: resolution as Task["resolution"] } : {}),
    })

    await store.putTask(makeLegacyTask("task:old-completed", "closed", "completed"))
    await store.putTask(makeLegacyTask("task:old-unset", "closed"))
    await store.putTask(makeLegacyTask("task:old-superseded", "closed", "superseded"))
    await store.putTask(makeLegacyTask("task:keep-open", "open"))
    await store.putTask(makeLegacyTask("task:keep-declined", "declined", "declined"))

    const scriptPath = resolve(process.cwd(), "scripts", "migrate_closed_task_status.mjs")
    const mod = (await import(pathToFileURL(scriptPath).href)) as {
      migrateClosedTasks: (
        s: SqliteStore,
        opts?: { apply?: boolean },
      ) => Promise<{ total: number; migrated: Array<{ id: string; to: string }>; applied: boolean }>
    }

    // Dry-run does not mutate records.
    const dry = await mod.migrateClosedTasks(store, { apply: false })
    assert.equal(dry.applied, false)
    assert.equal(dry.total, 5)
    assert.equal(dry.migrated.length, 3)
    assert.equal((await store.getTask("task:old-completed"))?.value.status, "closed" as TaskStatus)

    // Apply writes the migrated statuses.
    const applied = await mod.migrateClosedTasks(store, { apply: true })
    assert.equal(applied.applied, true)
    assert.equal(applied.migrated.length, 3)
    assert.equal((await store.getTask("task:old-completed"))?.value.status, "resolved")
    assert.equal((await store.getTask("task:old-unset"))?.value.status, "resolved")
    assert.equal((await store.getTask("task:old-superseded"))?.value.status, "superseded")
    assert.equal((await store.getTask("task:keep-open"))?.value.status, "open")
    assert.equal((await store.getTask("task:keep-declined"))?.value.status, "declined")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
