import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../src/core/model.js"
import { REQUEST_OPEN, STATE_QUESTION, STATE_VALIDATED } from "../src/core/states.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { SplitStore } from "../src/store/split-store.js"
import { buildResumeSessionArgs } from "../src/ui/launch-session.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { TaskDetail, TaskOverviewItem } from "../page/types.js"

const NOW_MS = Date.parse("2026-12-30T10:00:00.000Z")

function makeOpenMessage(overrides: Partial<MessageRecord> & { id: string; session: string; stamp: string }): MessageRecord {
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    received: "2026-12-30T09:50:00.000Z",
    updatedAt: "2026-12-30T09:55:00.000Z",
    state: STATE_QUESTION,
    prompt: "Need choice",
    requests: [],
    ...overrides,
  }
}

describe("rattorney UI Option 1A resolution routes and Needs you now pathways (SRQ-RAT-213, SRQ-RAT-214)", () => {
  it("concludes open live requests via CSRF-guarded POST /api/requests/:id/close and refuses bad auth/payloads (WF-RAT-01)", async () => {
    const store = new MemoryStore()
    await store.init()
    const reqId = "2026-12-30T09-50-00-000Z_r1"
    await store.putMessage(
      makeOpenMessage({
        id: "msg:2026-12-30T09-50-00-000Z:ses-q1",
        session: "ses-q1",
        stamp: "2026-12-30T09-50-00-000Z",
        ide: "claude-code",
        state: STATE_VALIDATED,
        requests: [
          {
            id: reqId,
            state: REQUEST_OPEN,
            reading: { title: "Review release notes" },
            validation: { verdict: "judgement-needed", evidence: "Ready for approval" },
          },
        ],
      }),
    )

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, now: () => NOW_MS })
    const origin = server.url.slice(0, -1)
    try {
      assert.equal((await fetch(`${server.url}api/requests/${reqId}/close`)).status, 405)
      assert.equal(
        (
          await fetch(`${server.url}api/requests/${reqId}/close`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin },
            body: JSON.stringify({ kind: "accepted" }),
          })
        ).status,
        403,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/requests/${reqId}/close`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken },
            body: JSON.stringify({ kind: "invalid" }),
          })
        ).status,
        400,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/requests/missing_r1/close`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken },
            body: JSON.stringify({ kind: "superseded" }),
          })
        ).status,
        404,
      )

      const okRes = await fetch(`${server.url}api/requests/${encodeURIComponent(reqId)}/close`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken },
        body: JSON.stringify({ kind: "accepted", reason: "Looks great" }),
      })
      assert.equal(okRes.status, 200)
      const okData = (await okRes.json()) as { ok: boolean; requestId: string; kind: string }
      assert.equal(okData.ok, true)
      assert.equal(okData.requestId, reqId)
      assert.equal(okData.kind, "accepted")

      const liveRes = await fetch(`${server.url}api/requests`)
      const liveData = (await liveRes.json()) as { counts: { total: number } }
      assert.equal(liveData.counts.total, 0)
    } finally {
      await server.close()
    }
  })

  it("updates verification checks via POST /api/tasks/:id/verification with active-lease 409 fencing and keeps non-allowlisted routes 405 (WF-RAT-02)", async () => {
    const store = new MemoryStore()
    await store.init()
    const work = new WorkEngine(store)
    const openRes = await work.createTask({
      project: "rattorney",
      title: "Human checklist task",
      body: "Complete manual steps",
      verification: [{ check: "Step one" }, { check: "Step two" }],
      now: new Date(NOW_MS),
    })
    assert.ok(openRes.ok && openRes.value)
    const taskId = openRes.value.id

    const claimedRes = await work.createTask({
      project: "rattorney",
      title: "Actively claimed task",
      body: "Active agent",
      verification: [{ check: "Agent check" }],
      now: new Date(NOW_MS),
    })
    assert.ok(claimedRes.ok && claimedRes.value)
    await work.claimTask({ taskId: claimedRes.value.id, sessionId: "ses-active-holder", now: new Date(NOW_MS) })

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, now: () => NOW_MS })
    const origin = server.url.slice(0, -1)
    try {
      const headers = { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken }

      assert.equal((await fetch(`${server.url}api/tasks/${encodeURIComponent(taskId)}/verification`)).status, 405)
      assert.equal(
        (
          await fetch(`${server.url}api/tasks/${encodeURIComponent(taskId)}/verification`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin },
            body: JSON.stringify({ index: 1, status: "passed" }),
          })
        ).status,
        403,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/tasks/${encodeURIComponent(taskId)}/verification`, {
            method: "POST",
            headers,
            body: JSON.stringify({ index: 1, status: "passed", force: true }),
          })
        ).status,
        400,
      )

      const okRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(taskId)}/verification`, {
        method: "POST",
        headers,
        body: JSON.stringify({ index: 1, status: "passed", comment: "Verified in browser" }),
      })
      assert.equal(okRes.status, 200)
      const okPayload = (await okRes.json()) as { ok: boolean; task: TaskDetail }
      assert.equal(okPayload.ok, true)
      assert.equal(okPayload.task.verification[0]?.status, "passed")
      assert.equal(okPayload.task.verification[0]?.comment, "Verified in browser")
      assert.equal(okPayload.task.verificationSummary.passed, 1)

      // Active live lease stays fenced (409)
      const fencedRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(claimedRes.value.id)}/verification`, {
        method: "POST",
        headers,
        body: JSON.stringify({ index: 1, status: "passed" }),
      })
      assert.equal(fencedRes.status, 409)

      // Non-allowlisted routes stay strictly 405
      for (const path of [
        "api/tasks",
        `api/tasks/${encodeURIComponent(taskId)}/close`,
        `api/tasks/${encodeURIComponent(taskId)}/unveto`,
        `api/tasks/${encodeURIComponent(taskId)}/snooze`,
        "api/requests",
        "api/backend",
      ]) {
        assert.equal((await fetch(`${server.url}${path}`, { method: "POST", headers, body: "{}" })).status, 405, `${path} must stay 405`)
      }
    } finally {
      await server.close()
    }
  })

  it("resolves parked offline conflicts via CSRF-guarded POST /api/backend/conflicts/resolve (WF-RAT-04)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-ui-conflict-resolve-"))
    try {
      const board = new MemoryStore()
      await board.init()
      const taskId = "task:2026-12-30T09-00-00-000Z-conflicted-work"
      await board.putTask({
        id: taskId,
        schemaVersion: 1,
        type: "task",
        title: "Board task title",
        body: "Board body",
        project: "rattorney",
        status: "open",
        blockedBy: [],
        verification: [],
        notes: [],
        commits: [],
        requestIds: [],
        createdAt: "2026-12-30T09:00:00.000Z",
        updatedAt: "2026-12-30T09:05:00.000Z",
      })
      const remote = new RemoteHttpStore({ url: "http://127.0.0.1:9", token: ["test", "conflict", "tok"].join("-") })
      remote.init = async () => {}
      remote.health = async () => ({ ok: true, backend: "remote", endpoint: "http://127.0.0.1:9", detail: "ok" })
      remote.getTask = (id) => board.getTask(id)
      remote.listTasks = (f) => board.listTasks(f)
      remote.putTask = (t) => board.putTask(t)
      remote.putTaskIfMatch = (t, rev) => board.putTaskIfMatch(t, rev)
      const cached = new CachedRemoteStore({ remote, cacheDir: dir })
      await cached.init()
      cached.outbox.put({
        db: "tasks",
        recordId: taskId,
        op: "put-if-match",
        state: "parked",
        seq: 1,
        createdAt: "2026-12-30T09:08:00.000Z",
        updatedAt: "2026-12-30T09:10:00.000Z",
        base: "1-old",
        latest: { id: taskId, title: "Local task title" },
        reason: "Revision conflict",
        conflict: {
          recordId: taskId,
          db: "tasks",
          base: "1-old",
          boardRev: "2-new",
          refusedValue: { id: taskId, title: "Local task title" },
          reason: "Revision conflict",
          at: "2026-12-30T09:10:00.000Z",
          session: "ses_conflict",
        },
      })
      const split = new SplitStore({ local: new MemoryStore(), shared: cached })
      await split.init()

      const server = await startRattorneyUiServer({ store: split, host: "127.0.0.1", port: 0, now: () => NOW_MS })
      const origin = server.url.slice(0, -1)
      const headers = { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken }
      try {
        assert.equal((await fetch(`${server.url}api/backend/conflicts/resolve`)).status, 405)
        assert.equal(
          (
            await fetch(`${server.url}api/backend/conflicts/resolve`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Origin: origin },
              body: JSON.stringify({ id: `tasks/${taskId}`, keep: "board" }),
            })
          ).status,
          403,
        )
        assert.equal(
          (
            await fetch(`${server.url}api/backend/conflicts/resolve`, {
              method: "POST",
              headers,
              body: JSON.stringify({ id: `tasks/${taskId}`, keep: "both" }),
            })
          ).status,
          400,
        )
        assert.equal(
          (
            await fetch(`${server.url}api/backend/conflicts/resolve`, {
              method: "POST",
              headers,
              body: JSON.stringify({ id: "tasks/nonexistent", keep: "board" }),
            })
          ).status,
          404,
        )

        const okRes = await fetch(`${server.url}api/backend/conflicts/resolve`, {
          method: "POST",
          headers,
          body: JSON.stringify({ id: `tasks/${taskId}`, keep: "remote" }),
        })
        assert.equal(okRes.status, 200)
        const payload = (await okRes.json()) as {
          ok: boolean
          keep: string
          backend: { offline?: { parkedConflicts: number } }
        }
        assert.equal(payload.ok, true)
        assert.equal(payload.keep, "remote")
        assert.equal(payload.backend.offline?.parkedConflicts, 0)
      } finally {
        await server.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("supports validated inline reply prompts on POST /api/launch/session across all four IDEs", async () => {
    assert.deepEqual(buildResumeSessionArgs("opencode", "s1", "/tmp/w", "Option A"), ["--session", "s1", "--prompt", "Option A", "/tmp/w"])
    assert.deepEqual(buildResumeSessionArgs("claude-code", "s2", "/tmp/w", "Option A"), ["--resume", "s2", "Option A"])
    assert.deepEqual(buildResumeSessionArgs("antigravity", "s3", "/tmp/w", "Option A"), ["--conversation", "s3", "--prompt-interactive", "Option A"])
    assert.deepEqual(buildResumeSessionArgs("codex", "s4", "/tmp/w", "Option A"), ["resume", "s4", "Option A"])

    const store = new MemoryStore()
    await store.init()
    await store.putMessage(
      makeOpenMessage({
        id: "msg:2026-12-30T09-50-00-000Z:ses-reply",
        session: "ses-reply",
        stamp: "2026-12-30T09-50-00-000Z",
        ide: "claude-code",
        repo: "/tmp",
        requests: [{ id: "2026-12-30T09-50-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Need reply" } }],
      }),
    )

    const spawned: Array<{ args: readonly string[] }> = []
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      launcher: {
        resolveBinary: (cmd) => (cmd === "ghostty" || cmd === "claude" ? `/usr/bin/${cmd}` : undefined),
        spawnProcess: (spec) => {
          spawned.push({ args: spec.args })
          return { pid: 9001 }
        },
      },
    })
    const origin = server.url.slice(0, -1)
    const headers = { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken }
    try {
      const badNull = await fetch(`${server.url}api/launch/session`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: "ses-reply", prompt: "bad\0byte" }),
      })
      assert.equal(badNull.status, 400)

      const okRes = await fetch(`${server.url}api/launch/session`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: "ses-reply", prompt: "Use option B" }),
      })
      assert.equal(okRes.status, 200)
      assert.equal(spawned.length, 1)
      assert.ok(spawned[0]!.args.includes("--resume"))
      assert.ok(spawned[0]!.args.includes("Use option B"))
    } finally {
      await server.close()
    }
  })

  it("renders Needs you now pathways for conflicts, manual unblock, live respond/accept, and promoted human checklist", async () => {
    interface NodeStub {
      tagName: string
      id: string
      className: string
      textContent: string
      value: string
      hidden: boolean
      disabled: boolean
      open: boolean
      type: string
      style: Record<string, string>
      dataset: Record<string, string>
      attributes: Record<string, string>
      children: NodeStub[]
      listeners: Record<string, Array<() => void>>
      readonly childElementCount: number
      appendChild(c: NodeStub): NodeStub
      replaceChildren(...c: NodeStub[]): void
      setAttribute(k: string, v: string): void
      addEventListener(t: string, fn: () => void): void
      click(): void
    }
    const makeEl = (tag: string): NodeStub => ({
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      textContent: "",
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
      get childElementCount() { return this.children.filter((c) => c.tagName !== "#TEXT").length },
      appendChild(c: NodeStub) { this.children.push(c); return c },
      replaceChildren(...c: NodeStub[]) { this.children = [...c] },
      setAttribute(k: string, v: string) { this.attributes[k] = v; if (k === "id") this.id = v },
      addEventListener(t: string, fn: () => void) { (this.listeners[t] ??= []).push(fn) },
      click() { for (const fn of this.listeners.click ?? []) fn() },
    })
    const flat = (n: NodeStub): NodeStub[] => [n, ...n.children.flatMap(flat)]
    const txt = (n: NodeStub): string => flat(n).map((x) => x.textContent).filter(Boolean).join(" ")
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (t: string) => makeEl(t),
      createTextNode: (s: string) => Object.assign(makeEl("#TEXT"), { textContent: s }),
      querySelector: () => null,
    }

    try {
      const needsMod = await import(new URL("../page/render-overview-needs.js", import.meta.url).href)
      const drawerMod = await import(new URL("../page/render-drawer.js", import.meta.url).href)
      const recordDrawerMod = await import(new URL("../page/render-record-drawer.js", import.meta.url).href)

      const manualBlocked: TaskOverviewItem = {
        id: "task:man-blk",
        shortId: "t-manblk",
        title: "Manual block task",
        project: "rattorney",
        status: "blocked",
        effectiveStatus: "blocked",
        holdReasons: ["manual-block"],
        tags: [],
        blockedBy: [],
        unresolvedBlockersCount: 0,
        deadlockedBlockersCount: 0,
        blockedPredecessorsCount: 0,
        blocksCount: 0,
        claimActive: false,
        leaseExpired: false,
        verificationSummary: { total: 1, passed: 0, failed: 0, pending: 1, skipped: 0 },
        notesCount: 1,
        latestNote: { at: "2026-12-30T09:00:00Z", text: "Waiting on npm publish" },
        commitsCount: 0,
        requirementsCount: 0,
        createdAt: "2026-12-30T08:00:00Z",
        updatedAt: "2026-12-30T09:00:00Z",
        isReady: false,
        isAuditPlan: false,
      }
      const conflict = {
        conflictId: "tasks/task:c1",
        db: "tasks" as const,
        recordId: "task:c1",
        shortId: "t-conf01",
        title: "Conflicted task",
        reason: "Revision mismatch",
        at: "2026-12-30T09:30:00Z",
        resolveCommand: "rattorney conflict resolve --id tasks/task:c1 --keep remote",
        keepCommand: "rattorney conflict resolve --id tasks/task:c1 --keep local",
      }
      const liveJudge = {
        id: "2026-12-30T09-55-00-000Z_r1",
        messageId: "msg:1",
        session: "ses-j1",
        ide: "claude-code",
        repoName: "demo-repo",
        title: "Approve Option 1A",
        promptPreview: "Approve",
        phase: "judgement-needed" as const,
        messageState: "validated",
        needsAttention: true,
        awaitingQuestions: [],
        validation: { verdict: "judgement needed" as const, evidence: "Checks green" },
        tags: [],
        requirements: [],
        pathsCount: 1,
        paths: ["a.ts"],
        receivedAt: "2026-12-30T09:50:00Z",
        updatedAt: "2026-12-30T09:55:00Z",
      }

      let acceptedId = ""
      let resolvedConflictKeep = ""
      const panel = needsMod.renderOverviewNeedsSection({
        tasks: [manualBlocked],
        liveRequests: [liveJudge],
        incidents: [],
        parkedConflictsCount: 1,
        conflicts: [conflict],
        nowMs: NOW_MS,
        callbacks: {
          onSelectTask: () => {},
          onLaunchTask: () => {},
          onHandBackTask: () => {},
          onSelectLiveRequest: () => {},
          onAcceptLiveRequest: (r: typeof liveJudge) => { acceptedId = r.id },
          onResumeSession: () => {},
          onSelectIncident: () => {},
          onResolveConflict: (_c: typeof conflict, keep: "remote" | "local" | "board" | "client") => { resolvedConflictKeep = keep },
          onOpenLiveAttention: () => {},
          onOpenTasksFilter: () => {},
          onOpenBackend: () => {},
        },
      })

      const nodes = flat(panel)
      assert.match(txt(panel), /Waiting on npm publish/)
      assert.ok(nodes.find((n) => n.dataset.action === "blocked-unblock"), "manual block must expose Unblock button")
      nodes.find((n) => n.dataset.action === "live-quick-accept")!.click()
      nodes.find((n) => n.dataset.action === "overview-conflict-remote")!.click()
      assert.equal(acceptedId, liveJudge.id)
      assert.equal(resolvedConflictKeep, "remote")

      // Live Request Drawer renders Respond & Resolve card with Reply + Accept + Dismiss
      const lBadges = makeEl("div")
      const lTitle = makeEl("h2")
      const lBody = makeEl("div")
      recordDrawerMod.renderLiveRequestDrawer(lBadges, lTitle, lBody, liveJudge, {}, () => {})
      assert.ok(flat(lBody).find((n) => n.dataset.action === "live-send-reply"))
      assert.ok(flat(lBody).find((n) => n.dataset.action === "live-accept-request"))
      assert.ok(flat(lBody).find((n) => n.dataset.action === "live-dismiss-request"))

      // Manual-blocked Task Drawer renders inline Unblock section + interactive verification Pass/Fail/Skip
      const tBadges = makeEl("div")
      const tTitle = makeEl("h2")
      const tBody = makeEl("div")
      const manualDetail: TaskDetail = {
        ...manualBlocked,
        body: "Details",
        predecessors: [],
        unresolvedBlockers: [],
        blocks: [],
        verification: [{ check: "Verify publish", status: "pending" }],
        notes: [],
        commits: [],
        requestIds: [],
      }
      drawerMod.renderTaskDetailDrawer(tBadges, tTitle, tBody, manualDetail, () => {}, {}, undefined, {
        onTaskUpdated: () => {},
      })
      assert.ok(flat(tBody).find((n) => n.dataset.action === "drawer-unblock-open"))
      assert.ok(flat(tBody).find((n) => n.dataset.verifyStatus === "passed"))
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })

  it("bulk-dismisses stale open requests via CSRF-guarded POST /api/requests/dismiss-stale and renders fold actions (SRQ-RAT-214, SRQ-RAT-218, WF-RAT-01)", async () => {
    const store = new MemoryStore()
    await store.init()
    const staleId1 = "2026-12-30T08-00-00-000Z_r1"
    const staleId2 = "2026-12-30T08-15-00-000Z_r1"
    const liveId = "2026-12-30T09-55-00-000Z_r1"
    await store.putMessage(
      makeOpenMessage({
        id: "msg:2026-12-30T08-00-00-000Z:ses-dead-1",
        session: "ses-dead-1",
        stamp: "2026-12-30T08-00-00-000Z",
        ide: "claude-code",
        requests: [{ id: staleId1, state: REQUEST_OPEN, reading: { title: "Dead session question 1" }, awaiting: ["Still needed?"] }],
      }),
    )
    await store.putMessage(
      makeOpenMessage({
        id: "msg:2026-12-30T08-15-00-000Z:ses-dead-2",
        session: "ses-dead-2",
        stamp: "2026-12-30T08-15-00-000Z",
        ide: "opencode",
        requests: [{ id: staleId2, state: REQUEST_OPEN, reading: { title: "Dead session question 2" }, awaiting: ["Confirm?"] }],
      }),
    )
    await store.putMessage(
      makeOpenMessage({
        id: "msg:2026-12-30T09-55-00-000Z:ses-live-1",
        session: "ses-live-1",
        stamp: "2026-12-30T09-55-00-000Z",
        ide: "codex",
        requests: [{ id: liveId, state: REQUEST_OPEN, reading: { title: "Active live question" }, awaiting: ["Proceed?"] }],
      }),
    )

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, now: () => NOW_MS })
    const origin = server.url.slice(0, -1)
    const headers = { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken }
    try {
      const health = (await (await fetch(`${server.url}healthz`)).json()) as { narrowActions?: string[] }
      assert.ok(health.narrowActions?.includes("request-dismiss-stale"))

      assert.equal((await fetch(`${server.url}api/requests/dismiss-stale`)).status, 405)
      assert.equal(
        (
          await fetch(`${server.url}api/requests/dismiss-stale`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin },
            body: JSON.stringify({ requestIds: [staleId1] }),
          })
        ).status,
        403,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/requests/dismiss-stale`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: "https://evil.example", "X-CSRF-Token": server.csrfToken },
            body: JSON.stringify({ requestIds: [staleId1] }),
          })
        ).status,
        403,
      )
      for (const badBody of [
        { requestIds: [] },
        { requestIds: [staleId1], kind: "accepted" },
        { requestIds: ["bad\0id"] },
        { requestIds: Array.from({ length: 101 }, (_, i) => `req_${i}`) },
      ]) {
        assert.equal(
          (await fetch(`${server.url}api/requests/dismiss-stale`, { method: "POST", headers, body: JSON.stringify(badBody) })).status,
          400,
        )
      }
      assert.equal(
        (
          await fetch(`${server.url}api/requests/dismiss-stale`, {
            method: "POST",
            headers,
            body: JSON.stringify({ requestIds: ["unknown_r1"] }),
          })
        ).status,
        404,
      )

      const okRes = await fetch(`${server.url}api/requests/dismiss-stale`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestIds: [staleId1, staleId2, staleId1, "already_gone_r9"], reason: "cleaned stale fold" }),
      })
      assert.equal(okRes.status, 200)
      const okData = (await okRes.json()) as { ok: boolean; kind: string; closed: string[]; missing: string[]; count: number }
      assert.equal(okData.ok, true)
      assert.equal(okData.kind, "superseded")
      assert.equal(okData.count, 2)
      assert.deepEqual(new Set(okData.closed), new Set([staleId1, staleId2]))
      assert.deepEqual(okData.missing, ["already_gone_r9"])

      const remaining = (await (await fetch(`${server.url}api/requests`)).json()) as { requests: Array<{ id: string }> }
      assert.deepEqual(remaining.requests.map((r) => r.id), [liveId])

      const closedMsg = await store.getMessage("msg:2026-12-30T08-00-00-000Z:ses-dead-1")
      assert.equal(closedMsg?.value.requests[0]?.decision?.kind, "superseded")
      assert.equal(closedMsg?.value.requests[0]?.decision?.reason, "cleaned stale fold")
    } finally {
      await server.close()
    }

    // Verify fold-card DOM controls, inline error recovery, and individual dismiss callback
    interface FoldNode {
      tagName: string; className: string; textContent: string; title: string
      hidden: boolean; disabled: boolean; open: boolean; type: string
      dataset: Record<string, string>; attributes: Record<string, string>
      children: FoldNode[]; listeners: Record<string, Array<(evt?: unknown) => void>>
      readonly childElementCount: number
      appendChild(c: FoldNode): FoldNode; replaceChildren(...c: FoldNode[]): void
      setAttribute(k: string, v: string): void; addEventListener(t: string, fn: (evt?: unknown) => void): void
      click(): void
    }
    const mk = (tag: string): FoldNode => ({
      tagName: tag.toUpperCase(), className: "", textContent: "", title: "",
      hidden: false, disabled: false, open: false, type: "", dataset: {}, attributes: {}, children: [], listeners: {},
      get childElementCount() { return this.children.filter((c) => c.tagName !== "#TEXT").length },
      appendChild(c: FoldNode) { this.children.push(c); return c },
      replaceChildren(...c: FoldNode[]) { this.children = [...c] },
      setAttribute(k: string, v: string) { this.attributes[k] = v },
      addEventListener(t: string, fn: (evt?: unknown) => void) { (this.listeners[t] ??= []).push(fn) },
      click() { for (const fn of this.listeners.click ?? []) fn({ preventDefault() {}, stopPropagation() {} }) },
    })
    const flat = (n: FoldNode): FoldNode[] => [n, ...n.children.flatMap(flat)]
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (t: string) => mk(t),
      createTextNode: (s: string) => Object.assign(mk("#TEXT"), { textContent: s }),
      querySelector: () => null,
    }
    try {
      const staleMod = await import(new URL("../page/render-overview-stale.js", import.meta.url).href)
      const mkStale = (id: string, session: string, ide: string, title: string, staleSignals: string[]) => ({
        id, messageId: `msg:${id}`, session, ide, title, promptPreview: title,
        phase: "question" as const, messageState: "question", needsAttention: true,
        awaitingQuestions: ["Still needed?"], staleSignals, tags: [], requirements: [],
        pathsCount: 0, paths: [], receivedAt: "2026-12-30T08:00:00Z", updatedAt: "2026-12-30T08:05:00Z",
      })
      const staleItems = [
        mkStale(staleId1, "ses-dead-1", "claude-code", "Dead session question 1", ["process-not-running", "worktree-missing"]),
        mkStale(staleId2, "ses-dead-2", "opencode", "Dead session question 2", ["linked-task-closed"]),
      ]
      let inspectedId = ""
      let dismissedOneId = ""
      let bulkCount = 0
      const fold = staleMod.renderStaleRequestsFold({
        staleRequests: staleItems,
        nowMs: NOW_MS,
        callbacks: {
          onSelectTask: () => {}, onLaunchTask: () => {}, onHandBackTask: () => {},
          onSelectLiveRequest: (r: { id: string }) => { inspectedId = r.id },
          onDismissLiveRequest: async (r: { id: string }) => { dismissedOneId = r.id; return { ok: true } },
          onDismissStaleRequests: async (list: readonly { id: string }[]) => { bulkCount = list.length; return { ok: false, detail: "Temporary refusal" } },
          onResumeSession: () => {}, onSelectIncident: () => {}, onOpenLiveAttention: () => {},
          onOpenTasksFilter: () => {}, onOpenBackend: () => {},
        },
      })
      assert.equal(fold.open, false)
      assert.equal(fold.dataset.overviewStaleFold, "1")
      const nodes = flat(fold)
      assert.deepEqual(
        nodes.filter((n) => Boolean(n.dataset.staleSignal)).map((n) => n.dataset.staleSignal),
        ["process-not-running", "worktree-missing", "linked-task-closed"],
      )
      const dismissAllBtn = nodes.find((n) => n.dataset.action === "dismiss-stale-requests")!
      assert.equal(dismissAllBtn.textContent, "Dismiss stale (2)")
      dismissAllBtn.click()
      await new Promise((r) => setTimeout(r, 0))
      assert.equal(bulkCount, 2)
      assert.equal(fold.open, true, "fold should open to surface inline alert on bulk dismiss failure")
      const errBox = nodes.find((n) => n.dataset.staleDismissError === "1")!
      assert.equal(errBox.hidden, false)
      assert.equal(dismissAllBtn.disabled, false)

      nodes.find((n) => n.dataset.action === "stale-inspect")!.click()
      nodes.find((n) => n.dataset.action === "stale-dismiss-one")!.click()
      assert.equal(inspectedId, staleId1)
      assert.equal(dismissedOneId, staleId1)
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
