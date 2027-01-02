import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../src/core/model.js"
import { REQUEST_OPEN, STATE_QUESTION, STATE_WORKING } from "../src/core/states.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { WorkEngine } from "../src/core/work-engine.js"
import type { Task } from "../src/core/work-model.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { SplitStore } from "../src/store/split-store.js"
import { buildParkedConflictDiff } from "../src/ui/conflict-diff.js"
import type { LiveRequestsResponse } from "../src/ui/requests-model.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { BackendTopologyStatus } from "../src/ui/backend-status.js"
import type { TaskDetailResponse, TaskOverviewResponse } from "../src/ui/task-overview-types.js"

const NOW_MS = Date.parse("2026-12-31T18:00:00.000Z")

interface StubNode {
  tagName: string
  id: string
  className: string
  textContent: string
  title: string
  value: string
  hidden: boolean
  disabled: boolean
  open: boolean
  type: string
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Record<string, string>
  children: StubNode[]
  listeners: Record<string, Array<(evt?: unknown) => void>>
  readonly childElementCount: number
  appendChild(c: StubNode): StubNode
  replaceChildren(...c: StubNode[]): void
  setAttribute(k: string, v: string): void
  addEventListener(t: string, fn: (evt?: unknown) => void): void
  click(): void
}

function makeEl(tag: string): StubNode {
  return {
    tagName: tag.toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    title: "",
    value: "",
    hidden: false,
    disabled: false,
    open: false,
    type: "",
    style: {},
    dataset: {},
    attributes: {},
    children: [],
    listeners: {},
    get childElementCount() {
      return this.children.filter((c) => c.tagName !== "#TEXT").length
    },
    appendChild(c: StubNode) {
      this.children.push(c)
      return c
    },
    replaceChildren(...c: StubNode[]) {
      this.children = [...c]
    },
    setAttribute(k: string, v: string) {
      this.attributes[k] = v
      if (k === "id") this.id = v
    },
    addEventListener(t: string, fn: (evt?: unknown) => void) {
      ;(this.listeners[t] ??= []).push(fn)
    },
    click() {
      for (const fn of this.listeners.click ?? []) fn({ stopPropagation() {}, preventDefault() {} })
    },
  }
}

function flatten(root: StubNode): StubNode[] {
  return [root, ...root.children.flatMap(flatten)]
}

function textOf(root: StubNode): string {
  return flatten(root)
    .map((n) => n.textContent)
    .filter(Boolean)
    .join(" ")
}

async function withStubDom<T>(fn: () => Promise<T>): Promise<T> {
  const prevDoc = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => makeEl(tag),
    createTextNode: (text: string) => Object.assign(makeEl("#TEXT"), { textContent: text }),
    querySelector: () => null,
  }
  try {
    return await fn()
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
}

function makeTask(overrides: Partial<Task> & { id: string; title: string }): Task {
  return {
    schemaVersion: 1,
    type: "task",
    project: "rattorney",
    status: "open",
    tags: [],
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "Task details",
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  }
}

describe("rattorney UI richer decision context across Needs you now and drawers (SRQ-RAT-212, SRQ-RAT-214)", () => {
  it("computes remote-vs-local status and field diffs flagging already-closed remote tasks and metadata-only roomPlan edits (WF-RAT-04)", () => {
    const baseTask = makeTask({
      id: "task:2026-12-20T10-00-00-000Z-stale-plan",
      title: "Migrate batch worker",
      body: "Original body",
      batch: { model: "claude-opus", roomEstimate: 0.15 },
    })
    const remoteSuperseded: Task = {
      ...baseTask,
      status: "superseded",
      resolution: "superseded",
      closedAt: "2026-12-22T18:00:00.000Z",
      updatedAt: "2026-12-22T18:00:00.000Z",
    }
    const localRoomPlanOnly: Task = {
      ...baseTask,
      status: "open",
      batch: {
        model: "claude-opus",
        roomEstimate: 0.15,
        roomPlan: { kind: "windows", windows: [{ start: "2026-12-31T18:00:00Z", end: "2026-12-31T23:00:00Z" }], writtenAt: "2026-12-31T17:00:00Z" },
      },
      updatedAt: "2026-12-31T17:00:00.000Z",
    }

    const metaDiff = buildParkedConflictDiff({
      db: "tasks",
      remoteValue: remoteSuperseded,
      localValue: localRoomPlanOnly,
      remoteRev: "4-remote",
      baseRev: "2-base",
    })
    assert.equal(metaDiff.remoteClosed, true)
    assert.equal(metaDiff.metadataOnlyLocal, true)
    assert.equal(metaDiff.summaryText, "roomPlan only")
    assert.equal(metaDiff.remote?.status, "superseded")
    assert.equal(metaDiff.remote?.closedAt, "2026-12-22T18:00:00.000Z")
    assert.equal(metaDiff.local?.status, "open")
    assert.deepEqual(
      metaDiff.changedFields.map((c) => [c.field, c.category]),
      [
        ["status", "status"],
        ["batch.roomPlan", "metadata"],
      ],
    )

    // Substantive local content edit against closed remote is NOT metadata-only
    const localContentEdit: Task = {
      ...localRoomPlanOnly,
      body: "Updated body with new implementation notes",
      notes: [{ at: "2026-12-31T17:05:00Z", text: "Added extra migration detail" }],
    }
    const contentDiff = buildParkedConflictDiff({
      db: "tasks",
      remoteValue: remoteSuperseded,
      localValue: localContentEdit,
    })
    assert.equal(contentDiff.remoteClosed, true)
    assert.equal(contentDiff.metadataOnlyLocal, false)
    assert.ok(contentDiff.changedFields.some((c) => c.field === "body" && c.category === "content"))
    assert.ok(contentDiff.changedFields.some((c) => c.field === "notes" && c.category === "content"))

    // Missing remote version degrades cleanly
    const missingRemoteDiff = buildParkedConflictDiff({ db: "tasks", localValue: localRoomPlanOnly })
    assert.equal(missingRemoteDiff.remoteClosed, false)
    assert.equal(missingRemoteDiff.metadataOnlyLocal, false)
    assert.equal(missingRemoteDiff.summaryText, "remote version unavailable in local cache")
  })

  it("exposes conflict diff on GET /api/backend and renders comparison cues + Sync Conflict Drawer (WF-RAT-04)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-conflict-ctx-"))
    try {
      const board = new MemoryStore()
      await board.init()
      const taskId = "task:2026-12-20T10-00-00-000Z-closed-conflict"
      const remoteTask = makeTask({
        id: taskId,
        title: "Already superseded task",
        status: "superseded",
        resolution: "superseded",
        closedAt: "2026-12-22T18:00:00.000Z",
        updatedAt: "2026-12-22T18:00:00.000Z",
        batch: { model: "claude-opus", roomEstimate: 0.1 },
      })
      const localTask = makeTask({
        id: taskId,
        title: "Already superseded task",
        status: "open",
        updatedAt: "2026-12-31T17:00:00.000Z",
        batch: {
          model: "claude-opus",
          roomEstimate: 0.1,
          roomPlan: { kind: "next-week", writtenAt: "2026-12-31T17:00:00.000Z" },
        },
      })
      await board.putTask(remoteTask)

      const remote = new RemoteHttpStore({ url: "http://127.0.0.1:9", token: ["tok", "diff", "test"].join("-") })
      remote.init = async () => {}
      remote.health = async () => ({ ok: true, backend: "remote", endpoint: "http://127.0.0.1:9", detail: "ok" })
      remote.getTask = (id) => board.getTask(id)
      remote.listTasks = (f) => board.listTasks(f)
      const cached = new CachedRemoteStore({ remote, cacheDir: dir })
      await cached.init()
      cached.outbox.put({
        db: "tasks",
        recordId: taskId,
        op: "put-if-match",
        state: "parked",
        seq: 1,
        createdAt: "2026-12-31T17:00:00.000Z",
        updatedAt: "2026-12-31T17:05:00.000Z",
        base: "1-old",
        latest: localTask,
        reason: `the remote server holds another version of ${taskId}`,
        conflict: {
          recordId: taskId,
          db: "tasks",
          base: "1-old",
          boardRev: "3-closed",
          boardValue: remoteTask,
          refusedValue: localTask,
          reason: `the remote server holds another version of ${taskId}`,
          at: "2026-12-31T17:05:00.000Z",
          session: "ses-plan",
        },
      })
      const split = new SplitStore({ local: new MemoryStore(), shared: cached })
      await split.init()

      const server = await startRattorneyUiServer({ store: split, host: "127.0.0.1", port: 0, now: () => NOW_MS })
      try {
        const res = await fetch(`${server.url}api/backend`)
        assert.equal(res.status, 200)
        const payload = (await res.json()) as { backend: BackendTopologyStatus }
        const conflict = payload.backend.offline?.conflicts?.[0]
        assert.ok(conflict?.diff)
        assert.equal(conflict.diff.remoteClosed, true)
        assert.equal(conflict.diff.metadataOnlyLocal, true)
        assert.equal(conflict.diff.summaryText, "roomPlan only")

        await withStubDom(async () => {
          const needsMod = await import(new URL("../page/render-overview-needs.js", import.meta.url).href)
          const conflictDrawerMod = await import(new URL("../page/render-conflict-drawer.js", import.meta.url).href)
          const conflictsMod = await import(new URL("../page/render-conflicts.js", import.meta.url).href)

          let inspectedId = ""
          const panel = needsMod.renderOverviewNeedsSection({
            tasks: [],
            liveRequests: [],
            incidents: [],
            parkedConflictsCount: 1,
            conflicts: [conflict],
            nowMs: NOW_MS,
            callbacks: {
              onSelectTask: () => {},
              onLaunchTask: () => {},
              onHandBackTask: () => {},
              onSelectLiveRequest: () => {},
              onResumeSession: () => {},
              onSelectIncident: () => {},
              onResolveConflict: () => {},
              onInspectConflict: (c: typeof conflict) => { inspectedId = c.conflictId },
              onOpenLiveAttention: () => {},
              onOpenTasksFilter: () => {},
              onOpenBackend: () => {},
            },
          })

          const panelText = textOf(panel)
          assert.match(panelText, /roomPlan only/)
          assert.match(panelText, /Board\s+superseded · 9d ago/)
          assert.match(panelText, /Local\s+open · roomPlan only/)
          const remoteBtn = flatten(panel).find((n) => n.dataset.action === "overview-conflict-remote")
          assert.ok(remoteBtn && remoteBtn.className.includes("lc-button-accent"))
          const titleBtn = flatten(panel).find((n) => n.className.includes("overview-item-title"))
          assert.ok(titleBtn)
          titleBtn.click()
          assert.equal(inspectedId, conflict.conflictId)

          // Sync Conflict Drawer renders safe-keep-remote callout and field diff rows
          const badges = makeEl("div")
          const titleEl = makeEl("h2")
          const bodyEl = makeEl("div")
          conflictDrawerMod.renderConflictDrawer(badges, titleEl, bodyEl, conflict, NOW_MS, { onSelectTask: () => {} })
          const drawerNodes = flatten(bodyEl)
          assert.equal(drawerNodes.find((n) => n.dataset.conflictCallout)?.dataset.conflictCallout, "safe-keep-remote")
          assert.ok(drawerNodes.find((n) => n.dataset.diffField === "status"))
          assert.ok(drawerNodes.find((n) => n.dataset.diffField === "batch.roomPlan"))
          assert.match(textOf(bodyEl), /Board record is already closed \(superseded · 9d ago\)/)

          // Storage Backends inspector also renders diff cues + Inspect diff trigger
          let inspClicked = false
          const inspector = conflictsMod.renderConflictsInspector([conflict], () => {}, undefined, undefined, () => {
            inspClicked = true
          }, NOW_MS)
          assert.match(textOf(inspector), /Board: superseded · 9d ago vs Local: open · roomPlan only/)
          flatten(inspector).find((n) => n.dataset.action === "conflict-inspect-diff")!.click()
          assert.equal(inspClicked, true)
        })
      } finally {
        await server.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("projects request holds and triage context on GET /api/requests and renders them in Overview, Live spotlight, and Drawer (WF-RAT-01)", async () => {
    const store = new MemoryStore()
    await store.init()
    const closedTaskId = "task:2026-12-20T10-00-00-000Z-linked-closed"
    await store.putTask(
      makeTask({
        id: closedTaskId,
        title: "Superseded linked task",
        status: "superseded",
        resolution: "superseded",
        closedAt: "2026-12-22T18:00:00.000Z",
        updatedAt: "2026-12-22T18:00:00.000Z",
      }),
    )

    const msg: MessageRecord = {
      schemaVersion: RECORD_SCHEMA_VERSION,
      type: "message",
      id: "msg:2026-12-29T10-00-00-000Z:ses-hold-dead",
      session: "ses-hold-dead",
      stamp: "2026-12-29T10-00-00-000Z",
      ide: "opencode",
      repo: "/nonexistent/demo-repo/.worktrees/dead-wt-uuid",
      branch: "session/ses-hold-dead",
      received: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:05:00.000Z",
      state: STATE_QUESTION,
      prompt: "Run migration after review",
      requests: [
        {
          id: "2026-12-29T10-00-00-000Z_r1",
          state: REQUEST_OPEN,
          reading: { title: "Apply schema migration", taskId: closedTaskId },
          awaiting: ["Confirm downtime window for migration?"],
          blockedPaths: ["db/migrations/004.sql"],
          holds: [
            { operation: "run the production migration", state: "open", createdAt: "2026-12-29T10:01:00.000Z" },
            { operation: "generate draft sql", state: "lifted", createdAt: "2026-12-29T10:00:30.000Z", answer: "Draft looks fine", liftedAt: "2026-12-29T10:02:00.000Z" },
          ],
        },
      ],
    }
    await store.putMessage(msg)

    // Also verify a working request carrying an open hold surfaces in needsAttention
    await store.putMessage({
      schemaVersion: RECORD_SCHEMA_VERSION,
      type: "message",
      id: "msg:2026-12-31T17-50-00-000Z:ses-working-hold",
      session: "ses-working-hold",
      stamp: "2026-12-31T17-50-00-000Z",
      ide: "codex",
      repo: "/tmp/demo-repo",
      received: "2026-12-31T17:50:00.000Z",
      updatedAt: "2026-12-31T17:55:00.000Z",
      state: STATE_WORKING,
      prompt: "Prepare publish",
      requests: [
        {
          id: "2026-12-31T17-50-00-000Z_r1",
          state: REQUEST_OPEN,
          reading: { title: "Publish npm package" },
          holds: [{ operation: "npm publish --access public", state: "open", createdAt: "2026-12-31T17:51:00.000Z" }],
        },
      ],
    })

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => NOW_MS,
      liveSessionDeps: {
        platform: "linux",
        env: { DISPLAY: ":0", PATH: "/usr/bin" },
        findBinary: (cmd) => `/usr/bin/${cmd}`,
        readProcess: () => null,
        execCommand: async (binary) => {
          if (binary.endsWith("/opencode")) return { ok: true, exitCode: 0, stdout: "[]", stderr: "" }
          if (binary.endsWith("/claude")) return { ok: true, exitCode: 0, stdout: "[]", stderr: "" }
          if (binary.endsWith("/wmctrl")) return { ok: true, exitCode: 0, stdout: "", stderr: "" }
          return { ok: false, exitCode: 1, stdout: "", stderr: "" }
        },
      },
    })
    try {
      const res = await fetch(`${server.url}api/requests`)
      assert.equal(res.status, 200)
      const data = (await res.json()) as LiveRequestsResponse
      assert.equal(data.counts.needsAttention, 2)

      const deadReq = data.requests.find((r) => r.session === "ses-hold-dead")
      assert.ok(deadReq)
      assert.equal(deadReq.holds?.length, 2)
      assert.deepEqual(deadReq.blockedPaths, ["db/migrations/004.sql"])
      assert.equal(deadReq.triage?.processState, "not-running")
      assert.equal(deadReq.triage?.worktree.state, "missing")
      assert.equal(deadReq.triage?.linkedTask?.status, "superseded")
      assert.equal(deadReq.triage?.linkedTask?.shortId, deriveShortTaskId(closedTaskId))

      await withStubDom(async () => {
        const needsMod = await import(new URL("../page/render-overview-needs.js", import.meta.url).href)
        const spotlightMod = await import(new URL("../page/render-live-spotlight.js", import.meta.url).href)
        const drawerMod = await import(new URL("../page/render-record-drawer.js", import.meta.url).href)

        const overview = needsMod.renderOverviewNeedsSection({
          tasks: [],
          liveRequests: [deadReq],
          incidents: [],
          parkedConflictsCount: 0,
          conflicts: [],
          nowMs: NOW_MS,
          callbacks: {
            onSelectTask: () => {},
            onLaunchTask: () => {},
            onHandBackTask: () => {},
            onSelectLiveRequest: () => {},
            onResumeSession: () => {},
            onSelectIncident: () => {},
            onOpenLiveAttention: () => {},
            onOpenTasksFilter: () => {},
            onOpenBackend: () => {},
          },
        })
        const ovText = textOf(overview)
        assert.match(ovText, /Hold: run the production migration/)
        assert.match(ovText, /Question: Confirm downtime window/)
        assert.match(ovText, /Not running/)
        assert.match(ovText, /worktree missing/)
        assert.match(ovText, new RegExp(`${deriveShortTaskId(closedTaskId)} superseded`))

        const spotlight = spotlightMod.renderLiveAttentionCard(deadReq, NOW_MS, {}, {
          onSelectRequest: () => {},
          onLoadSession: () => {},
          onSelectTask: () => {},
        })
        assert.ok(flatten(spotlight).find((n) => n.dataset.spotlightHold === deadReq.id))
        assert.match(textOf(spotlight), /Hold: run the production migration/)
        assert.match(textOf(spotlight), /Not running/)

        const badges = makeEl("div")
        const titleEl = makeEl("h2")
        const bodyEl = makeEl("div")
        drawerMod.renderLiveRequestDrawer(badges, titleEl, bodyEl, deadReq, {}, () => {})
        const dText = textOf(bodyEl)
        assert.ok(flatten(bodyEl).find((n) => n.dataset.liveHoldsSection === deadReq.id))
        assert.ok(flatten(bodyEl).find((n) => n.dataset.liveTriageSection === deadReq.id))
        assert.match(dText, /run the production migration/)
        assert.match(dText, /Lifted: generate draft sql/)
        assert.match(dText, /db\/migrations\/004\.sql/)
        assert.match(dText, /worktree missing/)
      })
    } finally {
      await server.close()
    }
  })

  it("projects pending checks and predecessor states on GET /api/tasks and renders pills + promoted blockers in drawer (WF-RAT-02)", async () => {
    const store = new MemoryStore()
    await store.init()
    const work = new WorkEngine(store)

    const predOngoing = await work.createTask({
      project: "rattorney",
      title: "Build upstream API",
      body: "Upstream work",
      verification: [
        { check: "Schema added", status: "passed" },
        { check: "Routes added", status: "passed" },
        { check: "Tests pass", status: "passed" },
        { check: "Docs updated", status: "pending" },
      ],
      now: new Date(NOW_MS - 3_600_000),
    })
    assert.ok(predOngoing.ok && predOngoing.value)
    await work.claimTask({ taskId: predOngoing.value.id, sessionId: "ses-upstream", now: new Date(NOW_MS - 1_800_000) })

    const predBlocked = await work.createTask({
      project: "rattorney",
      title: "Provision staging DB",
      body: "Blocked upstream",
      status: "blocked",
      now: new Date(NOW_MS - 7_200_000),
    })
    assert.ok(predBlocked.ok && predBlocked.value)

    const blockedDownstream = await work.createTask({
      project: "rattorney",
      title: "Deploy cockpit update",
      body: "Depends on upstream",
      blockedBy: [predOngoing.value.id, predBlocked.value.id],
      verification: [
        { check: "Desktop 1280px check", status: "pending" },
        { check: "Mobile 375px check", status: "pending" },
      ],
      now: new Date(NOW_MS - 600_000),
    })
    assert.ok(blockedDownstream.ok && blockedDownstream.value)

    const humanTask = await work.createTask({
      project: "rattorney",
      title: "Approve visual polish",
      body: "Manual sign-off",
      handoff: { to: "human", summary: "Inspect desktop and mobile layouts in browser" },
      verification: [
        { check: "Unit suite green", status: "passed" },
        { check: "Verify dark theme contrast", status: "failed" },
        { check: "Verify 375px touch targets", status: "pending" },
      ],
      now: new Date(NOW_MS - 900_000),
    })
    assert.ok(humanTask.ok && humanTask.value)

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, now: () => NOW_MS })
    try {
      const tasksRes = await fetch(`${server.url}api/tasks`)
      assert.equal(tasksRes.status, 200)
      const overviewData = (await tasksRes.json()) as TaskOverviewResponse

      const blockedItem = overviewData.tasks.find((t) => t.id === blockedDownstream.value!.id)
      const humanItem = overviewData.tasks.find((t) => t.id === humanTask.value!.id)
      assert.ok(blockedItem && humanItem)
      assert.deepEqual(blockedItem.pendingChecks, ["Desktop 1280px check", "Mobile 375px check"])
      assert.equal(blockedItem.predecessors?.length, 2)
      const ongoingRef = blockedItem.predecessors?.find((p) => p.id === predOngoing.value!.id)
      assert.equal(ongoingRef?.effectiveStatus, "ongoing")
      assert.equal(ongoingRef?.verificationSummary?.passed, 3)
      assert.equal(ongoingRef?.verificationSummary?.total, 4)

      assert.deepEqual(humanItem.failedChecks, ["Verify dark theme contrast"])
      assert.deepEqual(humanItem.pendingChecks, ["Verify 375px touch targets"])

      const detailRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(blockedDownstream.value!.id)}`)
      assert.equal(detailRes.status, 200)
      const detailData = (await detailRes.json()) as TaskDetailResponse
      const detailPred = detailData.task.unresolvedBlockers.find((p) => p.id === predOngoing.value!.id)
      assert.equal(detailPred?.verificationSummary?.passed, 3)
      assert.equal(detailPred?.verificationSummary?.total, 4)

      await withStubDom(async () => {
        const needsMod = await import(new URL("../page/render-overview-needs.js", import.meta.url).href)
        const drawerMod = await import(new URL("../page/render-drawer.js", import.meta.url).href)

        let selectedTaskId = ""
        const panel = needsMod.renderOverviewNeedsSection({
          tasks: overviewData.tasks,
          liveRequests: [],
          incidents: [],
          parkedConflictsCount: 0,
          conflicts: [],
          nowMs: NOW_MS,
          callbacks: {
            onSelectTask: (id: string) => { selectedTaskId = id },
            onLaunchTask: () => {},
            onHandBackTask: () => {},
            onSelectLiveRequest: () => {},
            onResumeSession: () => {},
            onSelectIncident: () => {},
            onOpenLiveAttention: () => {},
            onOpenTasksFilter: () => {},
            onOpenBackend: () => {},
          },
        })
        const pText = textOf(panel)
        const predShort = deriveShortTaskId(predOngoing.value!.id)
        const blkShort = deriveShortTaskId(predBlocked.value!.id)
        assert.match(pText, /Needs human/)
        assert.match(pText, /1\/3 checks/)
        assert.match(pText, new RegExp(`Blocked by ${blkShort} \\(blocked\\)`))
        assert.match(pText, /10m ago/)

        const blockedTitleBtn = flatten(panel).find(
          (n) => n.className.includes("overview-item-title") && n.textContent === "Deploy cockpit update",
        )
        assert.ok(blockedTitleBtn)
        blockedTitleBtn.click()
        assert.equal(selectedTaskId, blockedDownstream.value!.id)

        // Purely passive ongoing-waiting task (effectiveStatus "waiting" as classified by WorkEngine) moves into quiet "No action needed" fold with zero action buttons
        const passiveOnly = {
          ...blockedItem,
          effectiveStatus: "waiting" as const,
          holdReasons: ["predecessors" as const],
          blockedBy: [predOngoing.value!.id],
          unresolvedBlockersCount: 1,
          predecessors: [ongoingRef!],
        }
        const passivePanel = needsMod.renderOverviewNeedsSection({
          tasks: [passiveOnly],
          liveRequests: [],
          incidents: [],
          parkedConflictsCount: 0,
          conflicts: [],
          nowMs: NOW_MS,
          callbacks: {
            onSelectTask: () => {},
            onLaunchTask: () => {},
            onHandBackTask: () => {},
            onSelectLiveRequest: () => {},
            onResumeSession: () => {},
            onSelectIncident: () => {},
            onOpenLiveAttention: () => {},
            onOpenTasksFilter: () => {},
            onOpenBackend: () => {},
          },
        })
        const passiveFlat = flatten(passivePanel)
        assert.ok(passiveFlat.some((n) => n.className.includes("overview-calm-note")), "passive-only must show all-clear")
        const passiveFold = passiveFlat.find((n) => n.dataset.overviewPassiveFold === "1")
        assert.ok(passiveFold && passiveFold.open === false && passiveFold.className.includes("lc-rat-passive"))
        const passiveSummary = passiveFold.children.find((c) => c.tagName === "SUMMARY")!
        assert.equal(flatten(passiveSummary).filter((n) => n.tagName === "BUTTON").length, 0, "no action button on passive summary")
        assert.match(textOf(passivePanel), /Auto-unblocks when "Build upstream API" finishes/)
        assert.match(textOf(passivePanel), /Waiting for "Build upstream API" \(running · 3\/4 checks\)/)
        assert.equal(textOf(passiveSummary).includes(predShort), false, "passive summary should prefer predecessor title over raw ID")

        // Task Detail Drawer promotes Blocking Predecessors with 3/4 check progress
        const badges = makeEl("div")
        const titleEl = makeEl("h2")
        const bodyEl = makeEl("div")
        drawerMod.renderTaskDetailDrawer(badges, titleEl, bodyEl, detailData.task, () => {}, {})
        const promoted = flatten(bodyEl).find((n) => n.dataset.promotedBlockers === detailData.task.id)
        assert.ok(promoted, "expected promoted Blocking Predecessors section for blocked task")
        assert.match(textOf(promoted), /3\/4/)
        assert.match(textOf(bodyEl), /2 pending/)
      })
    } finally {
      await server.close()
    }
  })
})
