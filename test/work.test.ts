import { racingStore, AT, MINUTE } from "./work-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_LEASE_MS,
  MemoryStore,
  WorkEngine,
  makeIncidentId,
  makeTaskId,
  type Store,
} from "../src/index.js"

test("a task round-trips with its project, requirements and checklist", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const created = await engine.createTask({
    id: "task:2026-11-27-store-and-core-engine",
    title: "Store and core engine",
    project: "rattorney",
    body: "## Plan\n- store\n- engine",
    chain: "rattorney-tasks-incidents",
    requirements: [{ project: "rattorney", ucs: ["UC-RAT-003"], srqs: ["SRQ-RAT-009", "SRQ-RAT-012"] }],
    verification: [{ check: "npm run typecheck passes" }, { check: "npm test passes" }],
  })
  assert.equal(created.ok, true)

  const read = await engine.getTask("task:2026-11-27-store-and-core-engine")
  assert.equal(read?.project, "rattorney")
  assert.equal(read?.chain, "rattorney-tasks-incidents")
  assert.equal(read?.requirements?.[0].ucs?.[0], "UC-RAT-003")
  assert.deepEqual(read?.requirements?.[0].srqs, ["SRQ-RAT-009", "SRQ-RAT-012"])
  assert.equal(read?.status, "open")
  assert.deepEqual(read?.blockedBy, [])
  assert.deepEqual(read?.notes, [])
  assert.equal(read?.verification.length, 2)
  assert.equal(read?.verification[0].status, "pending")
  assert.equal(read?.schemaVersion, 1)
  assert.equal(read?.type, "task")

  // The store holds the same document and a revision that guards the next write.
  const stored = await store.getTask("task:2026-11-27-store-and-core-engine")
  assert.equal(stored?.value.title, "Store and core engine")
  assert.equal(typeof stored?.rev, "string")

  // A second task with the same id is refused.
  const again = await engine.createTask({
    id: "task:2026-11-27-store-and-core-engine",
    title: "Store and core engine",
    project: "rattorney",
  })
  assert.equal(again.ok, false)
  assert.equal(again.conflict, true)

  // The ids follow the documented shape.
  assert.equal(
    makeTaskId(new Date("2026-12-08T22:41:07.118Z"), "Add a check"),
    "task:2026-12-08T22-41-07-118Z-add-a-check",
  )
  assert.equal(makeIncidentId("2026-11-27", "cold build OOM"), "inc:2026-11-27-cold-build-oom")
})

test("a linear chain releases one task at a time", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p", blockedBy: ["task:a"] })
  await engine.createTask({ id: "task:c", title: "C", project: "p", blockedBy: ["task:b"] })

  const ready = await engine.listReadyTasks({ project: "p" })
  assert.deepEqual(ready.map((t) => t.id), ["task:a"])

  await engine.closeTask({ taskId: "task:a" })
  const afterA = await engine.listReadyTasks({ project: "p" })
  assert.deepEqual(afterA.map((t) => t.id), ["task:b"])

  await engine.closeTask({ taskId: "task:b" })
  const afterB = await engine.listReadyTasks({ project: "p" })
  assert.deepEqual(afterB.map((t) => t.id), ["task:c"])
})

test("a fan-in task waits for every predecessor", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p" })
  await engine.createTask({ id: "task:c", title: "C", project: "p", blockedBy: ["task:a", "task:b"] })

  assert.deepEqual((await engine.listReadyTasks({ project: "p" })).map((t) => t.id), ["task:a", "task:b"])

  await engine.closeTask({ taskId: "task:a" })
  assert.deepEqual((await engine.listReadyTasks({ project: "p" })).map((t) => t.id), ["task:b"])

  await engine.closeTask({ taskId: "task:b" })
  assert.deepEqual((await engine.listReadyTasks({ project: "p" })).map((t) => t.id), ["task:c"])
})

test("a cycle and a self-dependency are refused", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p", blockedBy: ["task:a"] })

  const selfDependency = await engine.createTask({
    id: "task:self",
    title: "Self",
    project: "p",
    blockedBy: ["task:self"],
  })
  assert.equal(selfDependency.ok, false)
  assert.equal(selfDependency.reason, "blocked")
  assert.match(selfDependency.detail ?? "", /cycle/)

  const cycle = await engine.updateTask("task:a", { blockedBy: ["task:b"] })
  assert.equal(cycle.ok, false)
  assert.equal(cycle.reason, "blocked")
  assert.match(cycle.detail ?? "", /task:a -> task:b -> task:a/)
})

test("a claim carries a lease and a fencing attempt", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })

  const claim = await engine.claimTask({
    taskId: "task:t",
    sessionId: "ses_a",
    worktree: "/wt/a",
    branch: "feature/a",
    now: AT,
  })
  assert.equal(claim.ok, true)
  assert.equal(claim.value?.status, "ongoing")
  assert.equal(claim.value?.claim?.sessionId, "ses_a")
  assert.equal(claim.value?.claim?.attempt, 1)
  assert.equal(claim.value?.claim?.worktree, "/wt/a")
  assert.equal(claim.value?.claim?.branch, "feature/a")
  assert.equal(claim.value?.claim?.claimedAt, AT.toISOString())
  assert.equal(claim.value?.claim?.leaseExpiresAt, new Date(AT.getTime() + DEFAULT_LEASE_MS).toISOString())

  // Another session is refused while the lease is alive.
  const refused = await engine.claimTask({
    taskId: "task:t",
    sessionId: "ses_b",
    now: new Date(AT.getTime() + MINUTE),
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, "leased")

  // The same session renews the lease without a new attempt.
  const renewed = await engine.claimTask({
    taskId: "task:t",
    sessionId: "ses_a",
    now: new Date(AT.getTime() + MINUTE),
  })
  assert.equal(renewed.ok, true)
  assert.equal(renewed.value?.claim?.attempt, 1)
  assert.equal(
    renewed.value?.claim?.leaseExpiresAt,
    new Date(AT.getTime() + MINUTE + DEFAULT_LEASE_MS).toISOString(),
  )
})

test("an expired lease is reclaimed lazily with a higher attempt", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })

  const afterExpiry = new Date(AT.getTime() + DEFAULT_LEASE_MS + 1000)
  // The lease ran out: nobody holds the task, so it is up for a new claim.
  const ready = await engine.listReadyTasks({ project: "p", now: afterExpiry })
  assert.deepEqual(ready.map((t) => t.id), ["task:t"])

  const reclaimed = await engine.claimTask({ taskId: "task:t", sessionId: "ses_b", now: afterExpiry })
  assert.equal(reclaimed.ok, true)
  assert.equal(reclaimed.value?.claim?.attempt, 2)
  assert.equal(reclaimed.value?.claim?.sessionId, "ses_b")

  // The new claim holds the task - it is not ready any more.
  const afterClaim = await engine.listReadyTasks({ project: "p", now: afterExpiry })
  assert.deepEqual(afterClaim.map((t) => t.id), [])
})

test("two sessions racing for one claim: the loser sees a conflict", async () => {
  const inner = new MemoryStore()
  await new WorkEngine(inner).createTask({ id: "task:race", title: "Race", project: "p" })

  // A competing writer lands between the engine's read and its guarded write.
  const racing = racingStore(inner, async () => {
    const snapshot = await inner.getTask("task:race")
    assert.ok(snapshot)
    await inner.putTaskIfMatch({ ...snapshot.value, title: "competing writer" }, snapshot.rev)
  })
  const result = await new WorkEngine(racing).claimTask({ taskId: "task:race", sessionId: "ses_b" })
  assert.equal(result.ok, false)
  assert.equal(result.conflict, true)
  assert.equal(result.reason, "conflict")

  // The competing write is the one that landed.
  const stored = await inner.getTask("task:race")
  assert.equal(stored?.value.title, "competing writer")
})

test("a zombie write with an old attempt is refused", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })

  const afterExpiry = new Date(AT.getTime() + DEFAULT_LEASE_MS + 1000)
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_b", now: afterExpiry })

  const zombie = await engine.updateTask(
    "task:t",
    { body: "stale" },
    { sessionId: "ses_a", attempt: 1, now: afterExpiry },
  )
  assert.equal(zombie.ok, false)
  assert.equal(zombie.reason, "fenced")

  // The same session with the stale token is fenced as well.
  const staleToken = await engine.updateTask(
    "task:t",
    { body: "stale" },
    { sessionId: "ses_b", attempt: 1, now: afterExpiry },
  )
  assert.equal(staleToken.ok, false)
  assert.equal(staleToken.reason, "fenced")

  // The holder of the claim writes.
  const current = await engine.updateTask(
    "task:t",
    { body: "fresh" },
    { sessionId: "ses_b", attempt: 2, now: afterExpiry },
  )
  assert.equal(current.ok, true)
  assert.equal(current.value?.body, "fresh")
})

test("a task is released, and the fencing token survives the release", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })

  const foreign = await engine.releaseTask({ taskId: "task:t", sessionId: "ses_b", now: AT })
  assert.equal(foreign.ok, false)
  assert.equal(foreign.reason, "fenced")

  const forced = await engine.releaseTask({ taskId: "task:t", sessionId: "ses_b", force: true, now: AT })
  assert.equal(forced.ok, true)
  assert.equal(forced.value?.status, "open")

  const claimedAgain = await engine.claimTask({ taskId: "task:t", sessionId: "ses_c", now: AT })
  assert.equal(claimedAgain.ok, true)
  assert.equal(claimedAgain.value?.claim?.attempt, 2)
})

test("the checklist is addressed by index and by check text", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:v",
    title: "V",
    project: "p",
    verification: [{ check: "typecheck passes" }, { check: "tests pass" }],
  })

  const byIndex = await engine.updateVerification({ taskId: "task:v", index: 1, status: "passed" })
  assert.equal(byIndex.ok, true)
  assert.equal(byIndex.value?.verification[0].status, "passed")
  assert.equal(typeof byIndex.value?.verification[0].updatedAt, "string")

  const byText = await engine.updateVerification({
    taskId: "task:v",
    check: "tests pass",
    status: "failed",
    comment: "3 failures",
  })
  assert.equal(byText.ok, true)
  assert.equal(byText.value?.verification[1].status, "failed")
  assert.equal(byText.value?.verification[1].comment, "3 failures")
  assert.equal(byText.value?.verification[0].status, "passed")

  const unknown = await engine.updateVerification({ taskId: "task:v", check: "nope", status: "passed" })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.reason, "not-found")

  const outOfRange = await engine.updateVerification({ taskId: "task:v", index: 7, status: "passed" })
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.reason, "not-found")
})

test("the notes of a task are append-only", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:n", title: "N", project: "p" })

  await engine.addTaskNote({ taskId: "task:n", text: "first", kind: "info" })
  const second = await engine.addTaskNote({ taskId: "task:n", text: "second", kind: "handoff" })

  assert.equal(second.value?.notes.length, 2)
  assert.equal(second.value?.notes[0].text, "first")
  assert.equal(second.value?.notes[0].kind, "info")
  assert.equal(second.value?.notes[1].text, "second")
  assert.equal(second.value?.notes[1].kind, "handoff")
  assert.equal(typeof second.value?.notes[0].at, "string")
})

test("closing a task refuses a pending or failed check unless it is forced", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:c",
    title: "C",
    project: "p",
    verification: [{ check: "tests pass" }, { check: "docs updated" }],
  })

  const refused = await engine.closeTask({ taskId: "task:c" })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, "verification-incomplete")
  assert.equal(refused.blocking?.length, 2)
  assert.equal(refused.blocking?.[0].index, 1)
  assert.equal(refused.blocking?.[0].check, "tests pass")

  await engine.updateVerification({ taskId: "task:c", index: 1, status: "passed" })
  await engine.updateVerification({ taskId: "task:c", index: 2, status: "failed" })

  const stillRefused = await engine.closeTask({ taskId: "task:c" })
  assert.equal(stillRefused.ok, false)
  assert.equal(stillRefused.blocking?.length, 1)
  assert.equal(stillRefused.blocking?.[0].check, "docs updated")

  const forced = await engine.closeTask({ taskId: "task:c", force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.value?.status, "resolved")
  assert.equal(forced.value?.resolution, "completed")
  assert.equal(typeof forced.value?.closedAt, "string")

  // A declined task skips the checklist gate.
  await engine.createTask({
    id: "task:d",
    title: "D",
    project: "p",
    verification: [{ check: "tests pass" }],
  })
  const declined = await engine.closeTask({ taskId: "task:d", resolution: "declined" })
  assert.equal(declined.ok, true)
  assert.equal(declined.value?.status, "declined")
  assert.equal(declined.value?.resolution, "declined")
})

test("a closed or declined task cannot be claimed", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.closeTask({ taskId: "task:t" })

  const claim = await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })
  assert.equal(claim.ok, false)
  assert.equal(claim.reason, "closed")
})

test("a task with an open predecessor cannot be claimed", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p", blockedBy: ["task:a"] })

  const blocked = await engine.claimTask({ taskId: "task:b", sessionId: "ses_a", now: AT })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, "blocked")

  const forced = await engine.claimTask({
    taskId: "task:b",
    sessionId: "ses_a",
    ignoreDependencies: true,
    now: AT,
  })
  assert.equal(forced.ok, true)
})
