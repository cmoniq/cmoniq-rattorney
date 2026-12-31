/**
 * Proves TST-RAT-224 online concurrency hardening: concurrent claims on conflicting tasks
 * (`conflictsWith`) without `parallel: true` never produce dual grants against either the remote
 * HTTP store or the local SQLite store, while preserving unrelated work, `parallel: true` notices,
 * metadata/history integrity, and stale attempt fencing.
 */
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { isClaimActive, MemoryStore, SqliteStore, WorkEngine, type Store } from "../src/index.js"
import { takeParallelWorkNotices } from "../src/adapters/parallel-work-notices.js"
import { createSessionWarningStore } from "../src/adapters/session-warning-store.js"
import {
  createBarrier,
  instrumentStore,
  makeClaimRaceTempDir,
  resetTasksOpen,
  seedConflictingTasks,
  startSqliteHttpServer,
  TASK_A,
  TASK_B,
  TASK_C,
} from "./task-claim-race-fixture.js"

test("simultaneous conflicting claims against RemoteHttpStore and SqliteStore never grant twice (SRQ-RAT-224)", async (t) => {
  const dir = makeClaimRaceTempDir("both-stores")
  const env = await startSqliteHttpServer(dir)
  const localDbPath = join(dir, "local.sqlite")
  const localAdmin = new SqliteStore({ path: localDbPath })
  const localH1 = new SqliteStore({ path: localDbPath })
  const localH2 = new SqliteStore({ path: localDbPath })
  t.after(async () => {
    localH1.close()
    localH2.close()
    localAdmin.close()
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await localAdmin.init()

  const backends: Array<{ label: string; admin: Store; makePair: () => [Store, Store] }> = [
    { label: "RemoteHttpStore", admin: env.backend, makePair: () => [env.newClient(), env.newClient()] },
    { label: "SqliteStore", admin: localAdmin, makePair: () => [localH1, localH2] },
  ]

  for (const { label, admin, makePair } of backends) {
    for (const asymmetric of [false, true]) {
      const aId = `${TASK_A}-${asymmetric ? "asym" : "sym"}`
      const bId = `${TASK_B}-${asymmetric ? "asym" : "sym"}`
      const work = new WorkEngine(admin)
      await work.createTask({ id: aId, title: aId, project: "demo" })
      await work.createTask({ id: bId, title: bId, project: "demo" })
      if (asymmetric) {
        const docA = (await admin.getTask(aId))!.value
        await admin.putTask({ ...docA, conflictsWith: [bId] })
      } else {
        await work.updateTask(aId, { conflictsWith: [bId] })
      }

      // 1. Barriered lockstep (both write, then both re-read) -> 0 dual grants
      for (let i = 0; i < 12; i++) {
        await resetTasksOpen(admin, [aId, bId])
        const [raw1, raw2] = makePair()
        const beforeWrite = createBarrier(2, `${label}-write-${i}`)
        const beforeRecheck = createBarrier(2, `${label}-recheck-${i}`)
        const s1 = instrumentStore(raw1, {
          beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
          beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
        })
        const s2 = instrumentStore(raw2, {
          beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
          beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
        })
        const [resA, resB] = await Promise.all([
          new WorkEngine(s1).claimTask({ taskId: aId, sessionId: `ses_a_${i}` }),
          new WorkEngine(s2).claimTask({ taskId: bId, sessionId: `ses_b_${i}` }),
        ])
        assert.equal(resA.ok, false, `${label} lockstep round ${i}: A must roll back`)
        assert.equal(resB.ok, false, `${label} lockstep round ${i}: B must roll back`)
        assert.equal(resA.reason, "blocked")
        assert.equal(resB.reason, "blocked")
        assert.equal((await admin.getTask(aId))?.value.status, "open")
        assert.equal((await admin.getTask(bId))?.value.status, "open")
      }

      // 2. Staggered overlap -> 1 grant, 1 clean refusal
      for (let i = 0; i < 8; i++) {
        await resetTasksOpen(admin, [aId, bId])
        const [raw1, raw2] = makePair()
        const bothPreChecked = createBarrier(2, `${label}-stag-${i}`)
        let releaseClient2!: () => void
        const waitClient1Done = new Promise<void>((resolve) => {
          releaseClient2 = resolve
        })
        const s1 = instrumentStore(raw1, {
          beforePut: ({ count }) => (count === 1 ? bothPreChecked.wait() : undefined),
        })
        const s2 = instrumentStore(raw2, {
          beforePut: async ({ count }) => {
            if (count === 1) {
              await bothPreChecked.wait()
              await waitClient1Done
            }
          },
        })
        const p1 = new WorkEngine(s1).claimTask({ taskId: aId, sessionId: `ses_sa_${i}` }).then((res) => {
          releaseClient2()
          return res
        })
        const p2 = new WorkEngine(s2).claimTask({ taskId: bId, sessionId: `ses_sb_${i}` })
        const [resA, resB] = await Promise.all([p1, p2])
        assert.equal(resA.ok, true)
        assert.equal(resB.ok, false)
        assert.equal(resB.reason, "blocked")
        assert.ok(resB.detail?.includes(aId))
        assert.equal((await admin.getTask(aId))?.value.status, "ongoing")
        assert.equal((await admin.getTask(bId))?.value.status, "open")
      }

      // 3. Unbarriered real concurrent claims -> never 2 grants
      for (let i = 0; i < 15; i++) {
        await resetTasksOpen(admin, [aId, bId])
        const [raw1, raw2] = makePair()
        const [resA, resB] = await Promise.all([
          new WorkEngine(raw1).claimTask({ taskId: aId, sessionId: `ses_fa_${i}` }),
          new WorkEngine(raw2).claimTask({ taskId: bId, sessionId: `ses_fb_${i}` }),
        ])
        assert.ok(!(resA.ok && resB.ok), `${label} unbarriered round ${i} granted both conflicting tasks`)
        const [finalA, finalB] = [await admin.getTask(aId), await admin.getTask(bId)]
        assert.ok(!(finalA?.value.status === "ongoing" && finalB?.value.status === "ongoing"))
      }
    }
  }
})

test("worst-case dual refusal restores pre-claim metadata/history, keeps attempt expired, and retries cleanly (SRQ-RAT-224)", async () => {
  const store = new MemoryStore()
  await seedConflictingTasks(store)
  const t0 = new Date("2026-12-30T12:00:00.000Z")

  const docA = (await store.getTask(TASK_A))!.value
  await store.putTask({
    ...docA,
    handoff: { to: "agent", summary: "Continue parser cleanup", at: "2026-12-30T11:00:00.000Z", fromSession: "ses_prev" },
    reservation: { sessionId: "ses_a", reservedAt: "2026-12-30T11:59:00.000Z", expiresAt: "2026-12-30T12:04:00.000Z" },
    taskFocus: [{ label: "Inspect parser", status: "pending", resolvedAbilities: [] }],
  })
  const versionsBefore = ((await store.getTask(TASK_A))!.value.versions ?? []).length

  const beforeWrite = createBarrier(2)
  const beforeRecheck = createBarrier(2)
  const s1 = instrumentStore(store, {
    beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
    beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
  })
  const s2 = instrumentStore(store, {
    beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
    beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
  })

  const [resA, resB] = await Promise.all([
    new WorkEngine(s1).claimTask({ taskId: TASK_A, sessionId: "ses_a", now: t0 }),
    new WorkEngine(s2).claimTask({ taskId: TASK_B, sessionId: "ses_b", now: t0 }),
  ])
  assert.equal(resA.ok, false)
  assert.equal(resB.ok, false)

  const afterA = (await store.getTask(TASK_A))!.value
  assert.equal(afterA.status, "open")
  assert.equal(afterA.claim?.attempt, 1)
  assert.equal(isClaimActive(afterA.claim, t0.getTime()), false)
  assert.equal((afterA.versions ?? []).length, versionsBefore, "refused claim must leave zero phantom history versions")
  assert.equal(afterA.handoff?.summary, "Continue parser cleanup")
  assert.equal(afterA.reservation?.sessionId, "ses_a")
  assert.equal(afterA.taskFocus?.[0]?.status, "pending")

  const retryA = await new WorkEngine(store).claimTask({
    taskId: TASK_A,
    sessionId: "ses_a",
    now: new Date("2026-12-30T12:00:01.000Z"),
  })
  assert.equal(retryA.ok, true)
  assert.equal(retryA.value?.claim?.attempt, 2)

  const retryB = await new WorkEngine(store).claimTask({
    taskId: TASK_B,
    sessionId: "ses_b",
    now: new Date("2026-12-30T12:00:02.000Z"),
  })
  assert.equal(retryB.ok, false)
  assert.equal(retryB.reason, "blocked")
  assert.ok(retryB.detail?.includes(TASK_A) && retryB.detail?.includes("ses_a"))
})

test("3-way conflict chain (A <-> B <-> C) prevents overlaps while allowing non-conflicting A + C (SRQ-RAT-224)", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  for (const id of [TASK_A, TASK_B, TASK_C]) {
    await work.createTask({ id, title: id, project: "demo" })
  }
  await work.updateTask(TASK_B, { conflictsWith: [TASK_A, TASK_C] })

  const beforeWrite = createBarrier(3)
  const beforeRecheck = createBarrier(3)
  const makeClient = () =>
    new WorkEngine(
      instrumentStore(store, {
        beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
      }),
    )
  const [rA, rB, rC] = await Promise.all([
    makeClient().claimTask({ taskId: TASK_A, sessionId: "ses_1" }),
    makeClient().claimTask({ taskId: TASK_B, sessionId: "ses_2" }),
    makeClient().claimTask({ taskId: TASK_C, sessionId: "ses_3" }),
  ])
  assert.equal(Number(rA.ok) + Number(rB.ok) + Number(rC.ok), 0)

  const b2 = createBarrier(2)
  const r2 = createBarrier(2)
  const [pA, pC] = await Promise.all([
    new WorkEngine(
      instrumentStore(store, {
        beforePut: ({ count }) => (count === 1 ? b2.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? r2.wait() : undefined),
      }),
    ).claimTask({ taskId: TASK_A, sessionId: "ses_1" }),
    new WorkEngine(
      instrumentStore(store, {
        beforePut: ({ count }) => (count === 1 ? b2.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? r2.wait() : undefined),
      }),
    ).claimTask({ taskId: TASK_C, sessionId: "ses_3" }),
  ])
  assert.equal(pA.ok, true)
  assert.equal(pC.ok, true)

  const pB = await work.claimTask({ taskId: TASK_B, sessionId: "ses_2" })
  assert.equal(pB.ok, false)
  assert.equal(pB.reason, "blocked")
  assert.ok(pB.detail?.includes(TASK_A) && pB.detail?.includes(TASK_C))
})

test("unrelated parallel work is unaffected on RemoteHttpStore and SqliteStore (SRQ-RAT-224)", async (t) => {
  const dir = makeClaimRaceTempDir("unrelated")
  const env = await startSqliteHttpServer(dir)
  const localDbPath = join(dir, "local.sqlite")
  const localAdmin = new SqliteStore({ path: localDbPath })
  const localH1 = new SqliteStore({ path: localDbPath })
  const localH2 = new SqliteStore({ path: localDbPath })
  t.after(async () => {
    localH1.close()
    localH2.close()
    localAdmin.close()
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await localAdmin.init()
  await seedConflictingTasks(env.backend)
  await seedConflictingTasks(localAdmin)

  for (const [admin, makePair] of [
    [env.backend, () => [env.newClient(), env.newClient()]] as const,
    [localAdmin, () => [localH1, localH2]] as const,
  ]) {
    for (let i = 0; i < 10; i++) {
      await resetTasksOpen(admin, [TASK_A, TASK_B, TASK_C])
      const [raw1, raw2] = makePair()
      const beforeWrite = createBarrier(2)
      const beforeRecheck = createBarrier(2)
      const s1 = instrumentStore(raw1, {
        beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
      })
      const s2 = instrumentStore(raw2, {
        beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
      })
      const [resA, resC] = await Promise.all([
        new WorkEngine(s1).claimTask({ taskId: TASK_A, sessionId: `ses_a_${i}` }),
        new WorkEngine(s2).claimTask({ taskId: TASK_C, sessionId: `ses_c_${i}` }),
      ])
      assert.equal(resA.ok, true)
      assert.equal(resC.ok, true)
    }
  }
})

test("parallel: true grants, notices, mixed races, renewals, and expired-lease takeovers remain unaffected (SRQ-RAT-224)", async () => {
  const store = new MemoryStore()
  await seedConflictingTasks(store)
  const work = new WorkEngine(store)
  const t0 = new Date("2026-12-30T12:00:00.000Z")

  const resA = await work.claimTask({ taskId: TASK_A, sessionId: "ses_1", now: t0 })
  assert.equal(resA.ok, true)
  const resB = await work.claimTask({ taskId: TASK_B, sessionId: "ses_2", parallel: true, now: t0 })
  assert.equal(resB.ok, true)
  assert.ok(resB.parallelNotice?.includes(TASK_A))
  assert.deepEqual(resB.value?.claim?.parallelWith, [TASK_A])

  const warnings = createSessionWarningStore()
  const notices = await takeParallelWorkNotices(store, "ses_1", warnings)
  assert.equal(notices.length, 1)
  assert.ok(notices[0]?.kind === "say" && notices[0].text.includes(TASK_B) && notices[0].text.includes("ses_2"))
  assert.equal((await takeParallelWorkNotices(store, "ses_1", warnings)).length, 0)

  const renewed = await work.claimTask({ taskId: TASK_A, sessionId: "ses_1", now: new Date("2026-12-30T12:10:00.000Z") })
  assert.equal(renewed.ok, true)
  assert.equal(renewed.value?.claim?.attempt, 1)

  const takeover = await work.claimTask({ taskId: TASK_A, sessionId: "ses_3", now: new Date("2026-12-30T13:00:00.000Z") })
  assert.equal(takeover.ok, true)
  assert.equal(takeover.value?.claim?.attempt, 2)

  await resetTasksOpen(store)
  const b1 = createBarrier(2)
  const [raceA, raceB] = await Promise.all([
    new WorkEngine(instrumentStore(store, { beforePut: ({ count }) => (count === 1 ? b1.wait() : undefined) })).claimTask({
      taskId: TASK_A,
      sessionId: "ses_1",
      parallel: false,
      now: t0,
    }),
    new WorkEngine(instrumentStore(store, { beforePut: ({ count }) => (count === 1 ? b1.wait() : undefined) })).claimTask({
      taskId: TASK_B,
      sessionId: "ses_2",
      parallel: true,
      now: t0,
    }),
  ])
  assert.equal(raceB.ok, true)
  assert.equal(raceA.ok, false)
  assert.equal(raceA.reason, "blocked")

  await resetTasksOpen(store)
  const b2 = createBarrier(2)
  const [bothA, bothB] = await Promise.all([
    new WorkEngine(instrumentStore(store, { beforePut: ({ count }) => (count === 1 ? b2.wait() : undefined) })).claimTask({
      taskId: TASK_A,
      sessionId: "ses_1",
      parallel: true,
      now: t0,
    }),
    new WorkEngine(instrumentStore(store, { beforePut: ({ count }) => (count === 1 ? b2.wait() : undefined) })).claimTask({
      taskId: TASK_B,
      sessionId: "ses_2",
      parallel: true,
      now: t0,
    }),
  ])
  assert.equal(bothA.ok, true)
  assert.equal(bothB.ok, true)
})

test("stale ownership attempt fencing holds after rollback and rollback never clobbers a concurrent takeover (SRQ-RAT-224)", async () => {
  const store = new MemoryStore()
  await seedConflictingTasks(store)
  const work = new WorkEngine(store)
  const t0 = new Date("2026-12-30T12:00:00.000Z")

  const beforeWrite = createBarrier(2)
  const beforeRecheck = createBarrier(2)
  await Promise.all([
    new WorkEngine(
      instrumentStore(store, {
        beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
      }),
    ).claimTask({ taskId: TASK_A, sessionId: "ses_1", now: t0 }),
    new WorkEngine(
      instrumentStore(store, {
        beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
        beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
      }),
    ).claimTask({ taskId: TASK_B, sessionId: "ses_2", now: t0 }),
  ])
  const retry = await work.claimTask({ taskId: TASK_A, sessionId: "ses_1", now: new Date("2026-12-30T12:00:05.000Z") })
  assert.equal(retry.ok, true)
  assert.equal(retry.value?.claim?.attempt, 2)

  const zombie = await work.updateTask(
    TASK_A,
    { title: "Stale attempt write" },
    { sessionId: "ses_1", attempt: 1, now: new Date("2026-12-30T12:00:06.000Z") },
  )
  assert.equal(zombie.ok, false)
  assert.equal(zombie.reason, "fenced")

  await resetTasksOpen(store)
  const takeoverStore = instrumentStore(store, {
    afterPut: async ({ count }) => {
      if (count !== 1) return
      await work.claimTask({ taskId: TASK_B, sessionId: "ses_2", parallel: true, now: t0 })
      const taken = await work.claimTask({ taskId: TASK_A, sessionId: "ses_3", now: new Date("2026-12-30T13:00:00.000Z") })
      assert.equal(taken.ok, true)
      assert.equal(taken.value?.claim?.attempt, 2)
    },
  })
  const refused = await new WorkEngine(takeoverStore).claimTask({ taskId: TASK_A, sessionId: "ses_1", now: t0 })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, "blocked")

  const finalA = (await store.getTask(TASK_A))!.value
  assert.equal(finalA.status, "ongoing")
  assert.equal(finalA.claim?.sessionId, "ses_3")
  assert.equal(finalA.claim?.attempt, 2)
})
