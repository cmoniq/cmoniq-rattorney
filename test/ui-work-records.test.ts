import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { SplitStore } from "../src/store/split-store.js"
import { inspectBackendTopology } from "../src/ui/backend-status.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { IncidentOverviewResponse, MemoryOverviewResponse } from "../src/ui/work-records-model.js"

const FIXTURE_AUTH = ["test", "conflict", "fixture"].join("-")

describe("rattorney UI parked conflict inspector and read-only incidents/memories endpoints", () => {
  it("exposes sanitized parked conflict summaries and CLI resolution commands in backend status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rat-ui-conflicts-"))
    try {
      const remote = new RemoteHttpStore({ url: "http://127.0.0.1:9", token: FIXTURE_AUTH })
      remote.health = async () => ({ ok: true, backend: "remote", endpoint: "http://127.0.0.1:9", detail: "ok" })
      const cached = new CachedRemoteStore({ remote, cacheDir: dir })
      const taskId = "task:2026-12-26T10-00-00-000Z-conflicted-item"
      cached.outbox.put({
        db: "tasks",
        recordId: taskId,
        op: "put-if-match",
        base: "1-old",
        latest: { id: taskId, title: "Conflicted task title" },
        state: "parked",
        seq: 1,
        createdAt: "2026-12-26T10:00:00.000Z",
        updatedAt: "2026-12-26T10:05:00.000Z",
        conflict: {
          recordId: taskId,
          db: "tasks",
          base: "1-old",
          boardRev: "2-new",
          refusedValue: { id: taskId, title: "Conflicted task title" },
          reason: "Revision mismatch on board",
          at: "2026-12-26T10:05:00.000Z",
          session: "ses_conflict",
        },
      })

      const split = new SplitStore({ local: new MemoryStore(), shared: cached })
      const topology = await inspectBackendTopology(split, { env: {} })
      assert.equal(topology.state, "attention")
      assert.equal(topology.offline?.parkedConflicts, 1)
      assert.equal(topology.offline?.conflicts?.length, 1)
      const first = topology.offline?.conflicts?.[0]
      assert.ok(first)
      assert.equal(first.db, "tasks")
      assert.equal(first.recordId, taskId)
      assert.equal(first.shortId, deriveShortTaskId(taskId))
      assert.equal(first.title, "Conflicted task title")
      assert.equal(first.reason, "Revision mismatch on board")
      assert.equal(first.session, "ses_conflict")
      assert.equal(first.resolveCommand, `rattorney conflict resolve --id ${taskId}`)
      assert.equal(first.keepCommand, `rattorney conflict resolve --id ${taskId} --keep`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("serves read-only GET /api/incidents and GET /api/memories and rejects mutations with 405", async () => {
    const store = new MemoryStore()
    await store.init()

    await store.putIncident({
      id: "inc:2026-12-26-cache-timeout",
      schemaVersion: 1,
      type: "incident",
      title: "Unfiltered listTasks hit 5s timeout",
      severity: "high",
      status: "investigating",
      project: "rattorney",
      evidence: "journalctl logged timeout after 5000 ms",
      rootCause: "Unfiltered Mango scan across 6,850 tasks",
      remediationTaskIds: ["task:2026-12-26T12-00-00-000Z-fix-cache"],
      requestIds: [],
      commits: [],
      createdAt: "2026-12-26T11:00:00.000Z",
      updatedAt: "2026-12-26T11:30:00.000Z",
    })
    await store.putIncident({
      id: "inc:2026-12-25-old",
      schemaVersion: 1,
      type: "incident",
      title: "Resolved minor blip",
      severity: "low",
      status: "resolved",
      project: "wotter",
      remediationTaskIds: [],
      requestIds: [],
      commits: [],
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T11:00:00.000Z",
      resolvedAt: "2026-12-25T11:00:00.000Z",
    })

    await store.putMemory({
      id: "mem_2026-12-20_old-rule",
      schemaVersion: 1,
      type: "memory",
      title: "Old caching rule",
      date: "2026-12-20",
      tags: ["rattorney", "cache"],
      body: "Old memory body",
      createdAt: "2026-12-20T10:00:00.000Z",
    })
    await store.putMemory({
      id: "mem_2026-12-26_new-rule",
      schemaVersion: 1,
      type: "memory",
      title: "Delta-synced UI cache rule",
      date: "2026-12-26",
      kind: "mechanism",
      tags: ["rattorney", "ui"],
      body: "Use changesSince or active-status diffs instead of unfiltered listTasks.",
      supersedes: ["mem_2026-12-20_old-rule"],
      createdAt: "2026-12-26T15:00:00.000Z",
    })

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const incRes = await fetch(`${server.url}api/incidents`)
      assert.equal(incRes.status, 200)
      const incData = (await incRes.json()) as IncidentOverviewResponse
      assert.equal(incData.readOnly, true)
      assert.equal(incData.counts.total, 2)
      assert.equal(incData.counts.active, 1)
      assert.equal(incData.counts.highOrCriticalActive, 1)
      assert.equal(incData.incidents[0]?.id, "inc:2026-12-26-cache-timeout")
      assert.equal(
        incData.incidents[0]?.remediationTasks[0]?.shortId,
        deriveShortTaskId("task:2026-12-26T12-00-00-000Z-fix-cache"),
      )

      const memRes = await fetch(`${server.url}api/memories`)
      assert.equal(memRes.status, 200)
      const memData = (await memRes.json()) as MemoryOverviewResponse
      assert.equal(memData.readOnly, true)
      assert.equal(memData.counts.total, 2)
      assert.equal(memData.counts.active, 1)
      assert.equal(memData.counts.superseded, 1)
      assert.equal(memData.memories[0]?.id, "mem_2026-12-26_new-rule")
      assert.equal(memData.memories[0]?.kind, "mechanism")
      const oldMem = memData.memories.find((m) => m.id === "mem_2026-12-20_old-rule")
      assert.deepEqual(oldMem?.supersededBy, ["mem_2026-12-26_new-rule"])

      assert.equal((await fetch(`${server.url}api/incidents`, { method: "POST" })).status, 405)
      assert.equal((await fetch(`${server.url}api/memories`, { method: "DELETE" })).status, 405)
    } finally {
      await server.close()
    }
  })
})
