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

describe("rattorney UI parked conflict inspector and read-only incidents/memories endpoints (WF-RAT-04)", () => {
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
      const expectedKey = `tasks/${encodeURIComponent(taskId)}`
      assert.equal(first.conflictId, expectedKey)
      assert.equal(first.db, "tasks")
      assert.equal(first.recordId, taskId)
      assert.equal(first.shortId, deriveShortTaskId(taskId))
      assert.equal(first.title, "Conflicted task title")
      assert.equal(first.reason, "Revision mismatch on board")
      assert.equal(first.session, "ses_conflict")
      assert.equal(first.resolveCommand, `rattorney conflict resolve --id ${expectedKey} --keep remote`)
      assert.equal(first.keepCommand, `rattorney conflict resolve --id ${expectedKey} --keep local`)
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

  it("correlates remediation tasks and advisory triageSignals in GET /api/incidents and renders them on tickets, Overview, and drawer (SRQ-RAT-219)", async () => {
    const store = new MemoryStore()
    await store.init()

    const doneTaskId = "task:2026-12-20T12-00-00-000Z-done-remediation"
    await store.putTask({
      schemaVersion: 1,
      type: "task",
      id: doneTaskId,
      project: "rattorney",
      title: "Done remediation",
      status: "resolved",
      resolution: "completed",
      closedAt: "2026-12-22T12:00:00.000Z",
      tags: [],
      blockedBy: [],
      verification: [],
      notes: [],
      commits: [],
      requestIds: [],
      body: "Fixed",
      createdAt: "2026-12-20T12:00:00.000Z",
      updatedAt: "2026-12-22T12:00:00.000Z",
    })
    await store.putIncident({
      id: "inc:2026-12-20-all-done",
      schemaVersion: 1,
      type: "incident",
      title: "Mitigated incident with all tasks done and no root cause",
      severity: "medium",
      status: "mitigated",
      project: "rattorney",
      remediationTaskIds: [doneTaskId],
      requestIds: [],
      commits: [],
      createdAt: "2026-12-20T11:00:00.000Z",
      updatedAt: "2026-12-22T11:00:00.000Z",
    })
    await store.putIncident({
      id: "inc:2026-12-20-missing",
      schemaVersion: 1,
      type: "incident",
      title: "Open incident with missing task",
      severity: "high",
      status: "open",
      project: "rattorney",
      remediationTaskIds: ["task:2026-12-20T12-00-00-000Z-ghost"],
      requestIds: [],
      commits: [],
      createdAt: "2026-12-20T11:00:00.000Z",
      updatedAt: "2026-12-20T11:00:00.000Z",
    })

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    let incData: IncidentOverviewResponse
    try {
      const res = await fetch(`${server.url}api/incidents`)
      assert.equal(res.status, 200)
      incData = (await res.json()) as IncidentOverviewResponse
      const allDone = incData.incidents.find((i) => i.id === "inc:2026-12-20-all-done")
      assert.ok(allDone)
      assert.equal(allDone.remediationTasks[0]?.status, "resolved")
      assert.equal(allDone.remediationTasks[0]?.effectiveStatus, "closed")
      assert.equal(allDone.remediationTasks[0]?.missing ?? false, false)
      assert.deepEqual(allDone.triageSignals, ["all-remediation-tasks-closed", "mitigated-without-root-cause"])

      const missing = incData.incidents.find((i) => i.id === "inc:2026-12-20-missing")
      assert.ok(missing)
      assert.equal(missing.remediationTasks[0]?.missing, true)
      assert.deepEqual(missing.triageSignals, ["remediation-task-missing"])
    } finally {
      await server.close()
    }

    // Verify browser renderers surface advisory triageSignals on incident tickets, Overview rows, and detail drawer
    interface FakeNode {
      tagName: string
      className: string
      textContent: string
      title?: string
      dataset: Record<string, string>
      attributes: Record<string, string>
      style: Record<string, string>
      children: FakeNode[]
      childElementCount: number
      appendChild(child: FakeNode): FakeNode
      replaceChildren(...nodes: FakeNode[]): void
      setAttribute(name: string, value: string): void
      addEventListener(): void
    }
    const makeEl = (tagName: string): FakeNode => ({
      tagName: tagName.toUpperCase(),
      className: "",
      textContent: "",
      dataset: {},
      attributes: {},
      style: {},
      children: [],
      get childElementCount() {
        return this.children.filter((c) => c.tagName !== "#TEXT").length
      },
      appendChild(child: FakeNode) {
        this.children.push(child)
        return child
      },
      replaceChildren(...nodes: FakeNode[]) {
        this.children = [...nodes]
      },
      setAttribute(name: string, value: string) {
        this.attributes[name] = value
      },
      addEventListener() {},
    })
    const flatten = (root: FakeNode): FakeNode[] => [root, ...root.children.flatMap(flatten)]
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string) => Object.assign(makeEl("#TEXT"), { textContent: text }),
    }
    try {
      const ticketMod = (await import(new URL("../page/render-incident-ticket.js", import.meta.url).href)) as {
        renderIncidentTicket: (...args: unknown[]) => FakeNode
      }
      const overviewRowsMod = (await import(new URL("../page/render-overview-needs-rows.js", import.meta.url).href)) as {
        renderIncidentNeedRow: (...args: unknown[]) => FakeNode
      }
      const drawerMod = (await import(new URL("../page/render-record-drawer.js", import.meta.url).href)) as {
        renderIncidentDrawer: (...args: unknown[]) => void
      }
      const target = incData.incidents.find((i) => i.id === "inc:2026-12-20-all-done")!
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z")

      const ticket = ticketMod.renderIncidentTicket(target, nowMs, {}, {
        onSelectIncident: () => {},
        onSelectTask: () => {},
      })
      const ticketSignals = flatten(ticket)
        .filter((n) => Boolean(n.dataset.triageSignal))
        .map((n) => n.dataset.triageSignal)
      assert.deepEqual(ticketSignals, ["all-remediation-tasks-closed", "mitigated-without-root-cause"])

      const overviewRow = overviewRowsMod.renderIncidentNeedRow(target, nowMs, {
        onSelectTask: () => {},
        onLaunchTask: () => {},
        onHandBackTask: () => {},
        onSelectLiveRequest: () => {},
        onResumeSession: () => {},
        onSelectIncident: () => {},
        onOpenLiveAttention: () => {},
        onOpenTasksFilter: () => {},
        onOpenBackend: () => {},
      })
      const rowSignals = flatten(overviewRow)
        .filter((n) => Boolean(n.dataset.triageSignal))
        .map((n) => n.dataset.triageSignal)
      assert.deepEqual(rowSignals, ["all-remediation-tasks-closed", "mitigated-without-root-cause"])

      const drawerBadges = makeEl("div")
      const drawerTitle = makeEl("h2")
      const drawerBody = makeEl("div")
      drawerMod.renderIncidentDrawer(drawerBadges, drawerTitle, drawerBody, target, {}, () => {})
      const drawerSignals = flatten(drawerBody)
        .filter((n) => Boolean(n.dataset.triageSignal))
        .map((n) => n.dataset.triageSignal)
      assert.deepEqual(drawerSignals, ["all-remediation-tasks-closed", "mitigated-without-root-cause"])
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
