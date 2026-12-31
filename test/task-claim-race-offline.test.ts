/**
 * Proves TST-RAT-224 lost-connectivity & offline-replay hardening: mid-claim degradation on
 * `CachedRemoteStore` / `SplitStore` refuses loudly instead of trusting stale snapshots, same-host
 * offline caches prevent local dual grants, and `OfflineSync` parks colliding offline claims on
 * reconnect (including mid-replay races).
 */
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import {
  CachedRemoteStore,
  MemoryStore,
  outboxKey,
  SplitStore,
  StoreUnavailableError,
  WorkEngine,
  type Store,
} from "../src/index.js"
import {
  createBarrier,
  instrumentStore,
  makeClaimRaceTempDir,
  makeToggleableRemote,
  resetTasksOpen,
  seedConflictingTasks,
  startSqliteHttpServer,
  TASK_A,
  TASK_B,
} from "./task-claim-race-fixture.js"

test("mid-claim connectivity drop on CachedRemoteStore and SplitStore never falsely confirms from stale snapshot (SRQ-RAT-224)", async (t) => {
  const dir = makeClaimRaceTempDir("degraded-guard")
  const env = await startSqliteHttpServer(dir)
  t.after(async () => {
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await seedConflictingTasks(env.backend)

  for (const wrapSplit of [false, true]) {
    await resetTasksOpen(env.backend)
    let dropLink = false
    const flakyRemote = makeToggleableRemote(env.newClient(), () => dropLink, new Set(["listTasks", "health"]))
    const cached = new CachedRemoteStore({
      remote: flakyRemote,
      cacheDir: join(dir, wrapSplit ? "cache-split" : "cache-direct"),
      autoSync: false,
    })
    const clientStore: Store = wrapSplit
      ? new SplitStore({ local: new MemoryStore(), shared: cached })
      : cached
    await clientStore.listTasks()

    let client2Ok = false
    const wrapped = instrumentStore(clientStore, {
      beforePut: async ({ count }) => {
        if (count === 1) {
          const resB = await new WorkEngine(env.newClient()).claimTask({ taskId: TASK_B, sessionId: "ses_2" })
          client2Ok = resB.ok
        }
      },
      afterPut: ({ count }) => {
        if (count === 1) dropLink = true
      },
    })

    await assert.rejects(
      () => new WorkEngine(wrapped).claimTask({ taskId: TASK_A, sessionId: "ses_1" }),
      (err: unknown) => {
        assert.ok(err instanceof StoreUnavailableError)
        assert.ok(err.message.includes("ERROR:"))
        assert.ok(err.message.includes(TASK_A))
        assert.ok(err.message.includes(`rattorney task show ${TASK_A}`))
        return true
      },
    )
    assert.equal(client2Ok, true)
  }
})

test("same-workstation offline shared cache prevents local dual grants (SRQ-RAT-224)", async (t) => {
  const dir = makeClaimRaceTempDir("offline-same-host")
  const env = await startSqliteHttpServer(dir)
  t.after(async () => {
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await seedConflictingTasks(env.backend)

  let offline = false
  const sharedCacheDir = join(dir, "shared-cache")
  const c1 = new CachedRemoteStore({
    remote: makeToggleableRemote(env.newClient(), () => offline),
    cacheDir: sharedCacheDir,
    autoSync: false,
  })
  const c2 = new CachedRemoteStore({
    remote: makeToggleableRemote(env.newClient(), () => offline),
    cacheDir: sharedCacheDir,
    autoSync: false,
  })
  await c1.listTasks()
  offline = true

  const beforeWrite = createBarrier(2)
  const beforeRecheck = createBarrier(2)
  const s1 = instrumentStore(c1, {
    beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
    beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
  })
  const s2 = instrumentStore(c2, {
    beforePut: ({ count }) => (count === 1 ? beforeWrite.wait() : undefined),
    beforeListOngoing: ({ count }) => (count === 2 ? beforeRecheck.wait() : undefined),
  })
  const [resA, resB] = await Promise.all([
    new WorkEngine(s1).claimTask({ taskId: TASK_A, sessionId: "ses_off_1" }),
    new WorkEngine(s2).claimTask({ taskId: TASK_B, sessionId: "ses_off_2" }),
  ])
  assert.equal(resA.ok, false)
  assert.equal(resB.ok, false)
})

test("OfflineSync parks colliding offline open->ongoing claims on reconnect while allowing renewals, parallel: true, and explicit resolution (SRQ-RAT-224)", async (t) => {
  const dir = makeClaimRaceTempDir("offline-sync-park")
  const env = await startSqliteHttpServer(dir)
  t.after(async () => {
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await seedConflictingTasks(env.backend)

  let machine1Offline = false
  const makeMachine1 = (cacheSubdir: string) =>
    new CachedRemoteStore({
      remote: makeToggleableRemote(env.newClient(), () => machine1Offline),
      cacheDir: join(dir, cacheSubdir),
      sessionId: "ses_m1",
      autoSync: false,
    })

  // (a) Offline claim of A collides with online claim of B -> parked on sync, board stays (A=open, B=ongoing)
  const m1 = makeMachine1("cache-a")
  await m1.listTasks()
  machine1Offline = true
  const offA = await new WorkEngine(m1).claimTask({ taskId: TASK_A, sessionId: "ses_m1" })
  assert.equal(offA.ok, true)

  const onB = await new WorkEngine(env.newClient()).claimTask({ taskId: TASK_B, sessionId: "ses_m2" })
  assert.equal(onB.ok, true)

  machine1Offline = false
  const report = await m1.sync()
  assert.equal(report.parked, 1)
  assert.equal(report.outcomes[0]?.state, "parked")
  const reason = report.outcomes[0]?.reason ?? ""
  assert.ok(reason.includes("REFUSED:"), reason)
  assert.ok(reason.includes(TASK_A) && reason.includes(TASK_B) && reason.includes("ses_m2"), reason)
  assert.ok(reason.includes(`rattorney sync resolve ${outboxKey("tasks", TASK_A)}`), reason)
  assert.equal((await env.backend.getTask(TASK_A))?.value.status, "open")
  assert.equal((await env.backend.getTask(TASK_B))?.value.status, "ongoing")

  // (b) Resolving with --keep remote drops the parked claim cleanly
  const keptRemote = await m1.resolveConflict(outboxKey("tasks", TASK_A), "remote")
  assert.equal(keptRemote.ok, true)
  assert.equal(m1.listConflicts().length, 0)
  assert.equal((await env.backend.getTask(TASK_A))?.value.status, "open")

  // (c) Resolving with --keep local explicitly overrides and writes A
  await resetTasksOpen(env.backend)
  const m1b = makeMachine1("cache-b")
  await m1b.listTasks()
  machine1Offline = true
  await new WorkEngine(m1b).claimTask({ taskId: TASK_A, sessionId: "ses_m1" })
  await new WorkEngine(env.newClient()).claimTask({ taskId: TASK_B, sessionId: "ses_m2" })
  machine1Offline = false
  const parkedAgain = await m1b.sync()
  assert.equal(parkedAgain.parked, 1)

  const keptLocal = await m1b.resolveConflict(outboxKey("tasks", TASK_A), "local")
  assert.equal(keptLocal.ok, true, keptLocal.message)
  assert.equal((await env.backend.getTask(TASK_A))?.value.status, "ongoing")

  // (d) Offline renewal of an ALREADY-ongoing task replays cleanly while parallel conflict B is ongoing
  await m1b.listTasks()
  machine1Offline = true
  const renewedOffline = await new WorkEngine(m1b).renewLease({
    taskId: TASK_A,
    sessionId: "ses_m1",
    leaseMs: 45 * 60_000,
  })
  assert.equal(renewedOffline.ok, true)
  machine1Offline = false
  const renewSync = await m1b.sync()
  assert.equal(renewSync.parked, 0)
  assert.equal(renewSync.outcomes[0]?.state, "written")

  // (e) Offline claim with parallel: true beside known ongoing B replays cleanly
  await resetTasksOpen(env.backend, [TASK_A])
  const m1c = makeMachine1("cache-c")
  await m1c.listTasks()
  machine1Offline = true
  const parallelOffA = await new WorkEngine(m1c).claimTask({ taskId: TASK_A, sessionId: "ses_m1", parallel: true })
  assert.equal(parallelOffA.ok, true)
  assert.deepEqual(parallelOffA.value?.claim?.parallelWith, [TASK_B])
  machine1Offline = false
  const parallelSync = await m1c.sync()
  assert.equal(parallelSync.parked, 0)
  assert.equal(parallelSync.outcomes[0]?.state, "written")
  assert.equal((await env.backend.getTask(TASK_A))?.value.status, "ongoing")
})

test("OfflineSync post-write conflict re-check rolls back and parks if an online claim lands mid-replay (SRQ-RAT-224)", async (t) => {
  const dir = makeClaimRaceTempDir("offline-sync-race")
  const env = await startSqliteHttpServer(dir)
  t.after(async () => {
    await env.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await seedConflictingTasks(env.backend)

  let offline = false
  let injectRaceOnReplayPut = false
  const baseRemote = env.newClient()
  const racingRemote = new Proxy(baseRemote, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown
      if (typeof value !== "function") return value
      const name = String(prop)
      return async (...args: unknown[]) => {
        if (offline) {
          if (name === "health") return { ok: false, backend: "remote", endpoint: target.endpoint, detail: "offline" }
          throw new StoreUnavailableError("offline")
        }
        if (name === "putTaskIfMatch" && injectRaceOnReplayPut) {
          injectRaceOnReplayPut = false
          const resB = await new WorkEngine(env.newClient()).claimTask({ taskId: TASK_B, sessionId: "ses_online" })
          assert.equal(resB.ok, true)
        }
        return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
      }
    },
  })

  const cached = new CachedRemoteStore({
    remote: racingRemote,
    cacheDir: join(dir, "cache-race"),
    sessionId: "ses_m1",
    autoSync: false,
  })
  await cached.listTasks()
  offline = true
  const offA = await new WorkEngine(cached).claimTask({ taskId: TASK_A, sessionId: "ses_m1" })
  assert.equal(offA.ok, true)

  offline = false
  injectRaceOnReplayPut = true
  const report = await cached.sync()
  assert.equal(report.parked, 1)
  assert.equal(report.outcomes[0]?.state, "parked")
  assert.equal((await env.backend.getTask(TASK_A))?.value.status, "open")
  assert.equal((await env.backend.getTask(TASK_B))?.value.status, "ongoing")
})
