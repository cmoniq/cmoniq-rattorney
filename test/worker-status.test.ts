import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  CachedRemoteStore,
  DEFAULT_WORKER_STALE_AFTER_SECONDS,
  deriveShortTaskId,
  MemoryStore,
  RemoteHttpStore,
  SplitStore,
  SqliteStore,
  startRattorneyHttpServer,
  startRattorneyUiServer,
  WorkEngine,
  type SuperviseWorkersView,
  type WorkersOverviewResponse,
  type WorkerStatusView,
} from "../src/index.js"

const FULL_KEY = "full-key-workers-test-01"
const SUP_READ_KEY = "sup-read-key-workers-test-02"
const SUP_KEY = "sup-write-key-workers-test-03"
const DECIDE_KEY = "decide-key-workers-test-04"

describe("External worker status heartbeats (SRQ-RAT-230, WF-RAT-08)", () => {
  it("enforces PUT /supervise/workers/:id auth, strict allowlist, server-stamped heartbeatAt, stale detection, and GET /api/workers read-only 405", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const clock = { now: new Date("2026-12-31T12:00:00.000Z") }

    const task = await work.createTask({ project: "example", title: "Background build task", now: clock.now })
    assert.ok(task.ok && task.value)
    const taskId = task.value.id
    const shortId = deriveShortTaskId(taskId)

    const srv = await startRattorneyHttpServer({
      store,
      token: FULL_KEY,
      superviseReadToken: SUP_READ_KEY,
      superviseToken: SUP_KEY,
      decideToken: DECIDE_KEY,
      port: 0,
      now: () => clock.now,
    })

    const ui = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => clock.now.getTime(),
      cacheTasks: false,
    })

    try {
      const workerUrl = `${srv.url}/supervise/workers/worker-ci-01`
      const validBody = {
        label: "CI Runner 1",
        host: "build-host-1",
        state: "running",
        activeTaskId: taskId,
        summary: "Running unit tests",
        attributes: [
          { label: "Mode", value: "autonomous" },
          { label: "Queue", value: "nightly" },
        ],
        url: "https://ci.example/workers/worker-ci-01",
        staleAfterSeconds: 600,
      }

      // Unauthenticated -> 401
      const unauth = await fetch(workerUrl, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validBody),
      })
      assert.equal(unauth.status, 401)

      // supervise-read and decide -> 403 on PUT
      for (const token of [SUP_READ_KEY, DECIDE_KEY]) {
        const forbidden = await fetch(workerUrl, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(validBody),
        })
        assert.equal(forbidden.status, 403)
      }

      // Strict allowlist refusals -> 400 (caller heartbeatAt, >6 attributes, bad url, bad state, out-of-range staleAfterSeconds)
      const invalidBodies: unknown[] = [
        { ...validBody, heartbeatAt: "2020-01-01T00:00:00.000Z" },
        { ...validBody, unknownKey: "nope" },
        { ...validBody, state: "invalid-state" },
        { ...validBody, url: "javascript:alert(1)" },
        { ...validBody, url: "file:///tmp/x" },
        { ...validBody, staleAfterSeconds: 5 },
        { ...validBody, staleAfterSeconds: 999999 },
        { ...validBody, staleAfterSeconds: 60.5 },
        {
          ...validBody,
          attributes: Array.from({ length: 7 }, (_, i) => ({ label: `K${i}`, value: `V${i}` })),
        },
        { ...validBody, attributes: [{ label: "Mode", value: "auto", extra: 1 }] },
      ]
      for (const body of invalidBodies) {
        const res = await fetch(workerUrl, {
          method: "PUT",
          headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        assert.equal(res.status, 400, `must reject ${JSON.stringify(body)}`)
      }

      // Oversized payload (>16 KiB) -> 413
      const huge = await fetch(workerUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ...validBody, summary: "x".repeat(20_000) }),
      })
      assert.equal(huge.status, 413)

      // Bad worker id -> 400
      const badId = await fetch(`${srv.url}/supervise/workers/Bad_Upper`, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify(validBody),
      })
      assert.equal(badId.status, 400)

      // Valid PUT under supervise token -> 200 with server-stamped heartbeatAt
      const okPut = await fetch(workerUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify(validBody),
      })
      assert.equal(okPut.status, 200)
      const putJson = (await okPut.json()) as { worker: WorkerStatusView }
      assert.equal(putJson.worker.id, "worker-ci-01")
      assert.equal(putJson.worker.heartbeatAt, "2026-12-31T12:00:00.000Z")
      assert.equal(putJson.worker.stale, false)
      assert.equal(putJson.worker.ageSeconds, 0)

      // Second worker omitting staleAfterSeconds uses default 300s
      const okDefault = await fetch(`${srv.url}/supervise/workers/worker-default`, {
        method: "PUT",
        headers: { authorization: `Bearer ${FULL_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "Default Worker", state: "idle" }),
      })
      assert.equal(okDefault.status, 200)

      // GET /supervise/workers works for supervise-read, supervise, full (403 for decide)
      const decideGet = await fetch(`${srv.url}/supervise/workers`, {
        headers: { authorization: `Bearer ${DECIDE_KEY}` },
      })
      assert.equal(decideGet.status, 403)

      // Advance clock by 400 seconds: worker-default (>300s) is stale, worker-ci-01 (<=600s) is fresh
      clock.now = new Date("2026-12-31T12:06:40.000Z")
      const supGet = await fetch(`${srv.url}/supervise/workers`, {
        headers: { authorization: `Bearer ${SUP_READ_KEY}` },
      })
      assert.equal(supGet.status, 200)
      const supJson = (await supGet.json()) as SuperviseWorkersView
      assert.equal(supJson.workers.length, 2)
      const wCi = supJson.workers.find((w) => w.id === "worker-ci-01")!
      const wDef = supJson.workers.find((w) => w.id === "worker-default")!
      assert.equal(wCi.stale, false)
      assert.equal(wCi.ageSeconds, 400)
      assert.equal(wDef.stale, true)
      assert.equal(wDef.effectiveStaleAfterSeconds, DEFAULT_WORKER_STALE_AFTER_SECONDS)

      // Advance clock past 600s -> worker-ci-01 becomes stale too
      clock.now = new Date("2026-12-31T12:10:05.000Z")
      const uiWorkersUrl = new URL("/api/workers", ui.url)
      const uiGet = await fetch(uiWorkersUrl)
      assert.equal(uiGet.status, 200)
      const uiJson = (await uiGet.json()) as WorkersOverviewResponse
      assert.equal(uiJson.readOnly, true)
      const uiCi = uiJson.workers.find((w) => w.id === "worker-ci-01")!
      assert.equal(uiCi.stale, true)
      assert.equal(uiCi.activeTaskShortId, shortId)
      assert.equal(uiCi.activeTaskTitle, "Background build task")

      // Mutations on /api/workers are strictly rejected with HTTP 405 + Allow: GET, HEAD
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await fetch(uiWorkersUrl, { method })
        assert.equal(res.status, 405, `GET /api/workers must reject ${method} with 405`)
        assert.equal(res.headers.get("allow"), "GET, HEAD")
      }
    } finally {
      await ui.close()
      await srv.close()
    }
  })

  it("syncs worker status heartbeats across SqliteStore, RemoteHttpStore, CachedRemoteStore (including offline reads), and SplitStore", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rattorney-workers-sync-"))
    try {
      const serverStore = new SqliteStore({ path: join(tmp, "board.db") })
      await serverStore.init()
      const clock = { now: new Date("2026-12-31T13:00:00.000Z") }

      const srv = await startRattorneyHttpServer({
        store: serverStore,
        token: FULL_KEY,
        superviseToken: SUP_KEY,
        port: 0,
        now: () => clock.now,
      })

      try {
        // Push heartbeat via supervise token onto SQLite-backed remote server
        const putRes = await fetch(`${srv.url}/supervise/workers/remote-worker`, {
          method: "PUT",
          headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({
            label: "Remote Worker",
            host: "worker-box",
            state: "paused",
            summary: "Paused by operator",
            attributes: [{ label: "Mode", value: "manual" }],
            staleAfterSeconds: 3600,
          }),
        })
        assert.equal(putRes.status, 200)

        // Direct RemoteHttpStore reads it
        const remote = new RemoteHttpStore({ url: srv.url, token: FULL_KEY })
        const directList = await remote.listWorkerStatuses()
        assert.equal(directList.length, 1)
        assert.equal(directList[0]?.value.label, "Remote Worker")

        // CachedRemoteStore + SplitStore syncs it into local snapshot cache
        const cached = new CachedRemoteStore({
          remote,
          cacheDir: join(tmp, "cache"),
          now: () => clock.now,
        })
        const localSqlite = new SqliteStore({ path: join(tmp, "local.db") })
        const split = new SplitStore({ local: localSqlite, shared: cached })
        await split.init()

        const syncedList = await split.listWorkerStatuses()
        assert.equal(syncedList.length, 1)
        assert.equal(syncedList[0]?.value.state, "paused")

        // Stop server and verify CachedRemoteStore / SplitStore still serves the cached worker offline
        await srv.close()
        const offlineList = await split.listWorkerStatuses()
        assert.equal(offlineList.length, 1)
        assert.equal(offlineList[0]?.value.id, "remote-worker")
        assert.equal(offlineList[0]?.value.host, "worker-box")
      } finally {
        await srv.close().catch(() => {})
        serverStore.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
