import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import type { Task } from "../src/core/work-model.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { SplitStore } from "../src/store/split-store.js"
import { UnknownOpError, type ChangeDb, type ChangeFeed, type Store, type StoredDoc, type TaskFilter } from "../src/store/types.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import { createUiTaskCache } from "../src/ui/task-cache.js"

const FIXTURE_AUTH = ["test", "fixture", "unused"].join("-")

function sampleTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    schemaVersion: 1,
    type: "task",
    id,
    title: `Task ${id}`,
    project: "rattorney",
    body: "Detailed body",
    status: "open",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T02:00:00.000Z",
    ...overrides,
  }
}

describe("rattorney UI delta-synced task cache", () => {
  it("hydrates from snapshot.db and applies incremental changesSince deltas without full listTasks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rat-ui-cache-feed-"))
    try {
      const t1 = sampleTask("task:2026-12-26T01-00-00-000Z-one", { status: "open" })
      const t2 = sampleTask("task:2026-12-26T01-01-00-000Z-two", { status: "resolved", closedAt: "2026-12-26T01:30:00.000Z" })
      const t3 = sampleTask("task:2026-12-26T01-02-00-000Z-three", { status: "ongoing" })

      let unfilteredListCalls = 0
      let changesCalls = 0
      const fakeRemote = new RemoteHttpStore({ url: "http://127.0.0.1:9", token: FIXTURE_AUTH })
      fakeRemote.listTasks = async (filter?: TaskFilter): Promise<StoredDoc<Task>[]> => {
        if (!filter || (!filter.statuses && !filter.ids)) unfilteredListCalls += 1
        return []
      }
      fakeRemote.changesSince = async (_db: ChangeDb, since: string | undefined): Promise<ChangeFeed> => {
        changesCalls += 1
        assert.equal(since, "seq-10")
        return {
          cursor: "seq-11",
          results: [
            { id: t3.id, seq: "11", rev: "1-abc", deleted: false, doc: t3 as unknown as Record<string, unknown> },
            { id: t2.id, seq: "11", rev: "2-del", deleted: true },
          ],
        }
      }

      const cachedRemote = new CachedRemoteStore({ remote: fakeRemote, cacheDir: dir })
      cachedRemote.snapshot.applyChanges(
        "tasks",
        {
          upserts: new Map([
            [t1.id, { value: t1, rev: "1-a" }],
            [t2.id, { value: t2, rev: "1-b" }],
          ]),
          deleted: [],
          cursor: "seq-10",
        },
        "2026-12-26T02:00:00.000Z",
      )

      const split = new SplitStore({ local: new MemoryStore(), shared: cachedRemote })
      const cache = createUiTaskCache({ store: split, syncIntervalMs: 0 })
      try {
        const snap = await cache.getSnapshot({ forceRefresh: true })
        assert.equal(unfilteredListCalls, 0)
        assert.equal(changesCalls, 1)
        const ids = snap.tasks.map((t) => t.id).sort()
        assert.deepEqual(ids, [t1.id, t3.id].sort())
        assert.equal(cachedRemote.snapshot.cursor("tasks"), "seq-11")
      } finally {
        cache.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("falls back to active-status + newly-closed batch sync when changesSince returns UnknownOpError", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rat-ui-cache-tier2-"))
    try {
      const stillOpen = sampleTask("task:2026-12-26T01-00-00-000Z-still-open", { status: "open" })
      const wasOpenNowClosed = sampleTask("task:2026-12-26T01-01-00-000Z-was-open", { status: "open" })
      const closedVersion: Task = {
        ...wasOpenNowClosed,
        status: "resolved",
        resolution: "completed",
        closedAt: "2026-12-26T03:00:00.000Z",
        updatedAt: "2026-12-26T03:00:00.000Z",
      }
      const brandNew = sampleTask("task:2026-12-26T02-00-00-000Z-brand-new", { status: "resolved", closedAt: "2026-12-26T02:30:00.000Z" })

      const remoteDocs = new Map<string, Task>([
        [stillOpen.id, stillOpen],
        [closedVersion.id, closedVersion],
        [brandNew.id, brandNew],
      ])

      let unfilteredListCalls = 0
      let activeFilterCalls = 0
      let idsFilterCalls = 0
      let getTaskCalls = 0

      const fakeRemote = new RemoteHttpStore({ url: "http://127.0.0.1:9", token: FIXTURE_AUTH })
      fakeRemote.changesSince = async () => {
        throw new UnknownOpError("changesSince", "not supported")
      }
      fakeRemote.listTasks = async (filter?: TaskFilter): Promise<StoredDoc<Task>[]> => {
        if (filter?.statuses) {
          activeFilterCalls += 1
          const wanted = new Set(filter.statuses)
          return [...remoteDocs.values()].filter((t) => wanted.has(t.status)).map((value) => ({ value }))
        }
        if (filter?.ids) {
          idsFilterCalls += 1
          return filter.ids
            .map((id) => remoteDocs.get(id))
            .filter((value): value is Task => Boolean(value))
            .map((value) => ({ value }))
        }
        unfilteredListCalls += 1
        return [...remoteDocs.values()].map((value) => ({ value }))
      }
      fakeRemote.listTaskIds = async () => [...remoteDocs.keys()]
      fakeRemote.getTask = async (id: string) => {
        getTaskCalls += 1
        const value = remoteDocs.get(id)
        return value ? { value } : undefined
      }

      const cachedRemote = new CachedRemoteStore({ remote: fakeRemote, cacheDir: dir })
      cachedRemote.snapshot.writeDocs(
        "tasks",
        new Map([
          [stillOpen.id, { value: stillOpen }],
          [wasOpenNowClosed.id, { value: wasOpenNowClosed }],
        ]),
        "2026-12-26T02:00:00.000Z",
      )

      const split = new SplitStore({ local: new MemoryStore(), shared: cachedRemote })
      const cache = createUiTaskCache({ store: split, syncIntervalMs: 0 })
      try {
        const snap = await cache.getSnapshot({ forceRefresh: true })
        assert.equal(unfilteredListCalls, 0, "must never call unfiltered listTasks on network-backed store")
        assert.equal(activeFilterCalls, 1)
        assert.equal(idsFilterCalls, 1)

        const byId = new Map(snap.tasks.map((t) => [t.id, t]))
        assert.equal(byId.size, 3)
        assert.equal(byId.get(wasOpenNowClosed.id)?.status, "resolved")
        assert.equal(byId.get(brandNew.id)?.status, "resolved")

        // Single-task lookup via short ID uses cache resolution + getTask without any listTasks call
        const shortId = deriveShortTaskId(stillOpen.id)
        const detail = await cache.getTaskWithContext(shortId)
        assert.ok(detail)
        assert.equal(detail.task.id, stillOpen.id)
        assert.equal(detail.allTasks.length, 3)
        assert.equal(getTaskCalls, 1)
        assert.equal(unfilteredListCalls, 0)
      } finally {
        cache.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("compresses large /api/tasks JSON responses with gzip and truncates oversized latestNote previews", async () => {
    const store = new MemoryStore()
    await store.init()
    const longNote = "x".repeat(2000)
    for (let i = 0; i < 20; i += 1) {
      await store.putTask(
        sampleTask(`task:2026-12-26T01-${String(i).padStart(2, "0")}-00-000Z-item-${i}`, {
          notes: [{ at: "2026-12-26T02:00:00.000Z", text: longNote, kind: "info" }],
        }),
      )
    }

    const server = await startRattorneyUiServer({ store: store as Store, host: "127.0.0.1", port: 0 })
    try {
      const res = await fetch(`${server.url}api/tasks`, { headers: { "Accept-Encoding": "gzip" } })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get("content-encoding"), "gzip")
      const data = (await res.json()) as { tasks: Array<{ latestNote?: { text: string } }> }
      assert.equal(data.tasks.length, 20)
      assert.ok((data.tasks[0]?.latestNote?.text.length ?? 0) <= 240)
    } finally {
      await server.close()
    }
  })
})
