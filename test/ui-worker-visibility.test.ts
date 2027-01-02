import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import {
  buildTaskDetail,
  buildTaskOverview,
  buildWorkersOverview,
  MemoryStore,
  startRattorneyUiServer,
  WorkEngine,
  type TaskDetailResponse,
  type TaskOverviewResponse,
  type WorkersOverviewResponse,
} from "../src/index.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

describe("rattorney ui external task links & conditional Workers strip (SRQ-RAT-231, WF-RAT-04)", () => {
  it("exposes task links on /api/tasks and /api/tasks/:id and conditional worker views on /api/workers", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const now = new Date("2026-12-31T14:00:00.000Z")

    const created = await work.createTask({
      project: "example",
      title: "Worker-driven PR task",
      now,
    })
    assert.ok(created.ok && created.value)
    const taskId = created.value.id

    const claimed = await work.claimTask({ taskId, sessionId: "worker-session-1", now })
    assert.ok(claimed.ok && claimed.value)
    const attempt = claimed.value.claim!.attempt

    const link1 = await work.upsertTaskLink(
      taskId,
      {
        key: "pr-101",
        kind: "pr",
        label: "PR #101",
        url: "https://git.example/org/repo/pulls/101",
        state: "open",
      },
      { sessionId: "worker-session-1", attempt, now },
    )
    assert.ok(link1.ok)

    const link2 = await work.upsertTaskLink(
      taskId,
      {
        key: "rev-22",
        kind: "review",
        label: "Decision #22",
        url: "https://review.example/cards/22",
        state: "pending",
      },
      { sessionId: "worker-session-1", attempt, now },
    )
    assert.ok(link2.ok)

    const ui = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => now.getTime(),
      cacheTasks: false,
    })

    try {
      // Zero workers initially
      const emptyWorkersRes = await fetch(new URL("/api/workers", ui.url))
      assert.equal(emptyWorkersRes.status, 200)
      const emptyWorkers = (await emptyWorkersRes.json()) as WorkersOverviewResponse
      assert.deepEqual(emptyWorkers.workers, [])

      // /api/tasks and /api/tasks/:id both surface links
      const tasksRes = await fetch(new URL("/api/tasks", ui.url))
      assert.equal(tasksRes.status, 200)
      const overview = (await tasksRes.json()) as TaskOverviewResponse
      const item = overview.tasks.find((t) => t.id === taskId)
      assert.ok(item)
      assert.equal(item.links?.length, 2)
      assert.equal(item.links?.[0]?.key, "pr-101")

      const detailRes = await fetch(new URL(`/api/tasks/${encodeURIComponent(taskId)}`, ui.url))
      assert.equal(detailRes.status, 200)
      const detail = (await detailRes.json()) as TaskDetailResponse
      assert.equal(detail.task.links?.length, 2)
      assert.equal(detail.task.links?.[1]?.kind, "review")

      // Record one live worker and one stale worker
      await store.putWorkerStatus({
        id: "runner-alpha",
        schemaVersion: 1,
        type: "worker-status",
        label: "Runner Alpha",
        host: "build-node-1",
        state: "running",
        activeTaskId: taskId,
        summary: "Building release bundle",
        attributes: [{ label: "Mode", value: "autonomous" }],
        url: "https://ci.example/workers/runner-alpha",
        staleAfterSeconds: 600,
        heartbeatAt: "2026-12-31T13:58:00.000Z",
      })
      await store.putWorkerStatus({
        id: "runner-beta",
        schemaVersion: 1,
        type: "worker-status",
        label: "Runner Beta",
        host: "build-node-2",
        state: "paused",
        summary: "Awaiting operator resume",
        staleAfterSeconds: 300,
        heartbeatAt: "2026-12-31T13:45:00.000Z",
      })

      const workersRes = await fetch(new URL("/api/workers", ui.url))
      assert.equal(workersRes.status, 200)
      const workersPayload = (await workersRes.json()) as WorkersOverviewResponse
      assert.equal(workersPayload.workers.length, 2)
      const alpha = workersPayload.workers.find((w) => w.id === "runner-alpha")!
      const beta = workersPayload.workers.find((w) => w.id === "runner-beta")!
      assert.equal(alpha.stale, false)
      assert.equal(alpha.activeTaskShortId, item.shortId)
      assert.equal(alpha.activeTaskTitle, "Worker-driven PR task")
      assert.equal(beta.stale, true)
    } finally {
      await ui.close()
    }
  })

  it("renders built page modules with safe external link targets, conditional workers strip, and zero personal tool names", () => {
    const linksJs = readFileSync(join(PACKAGE_ROOT, "dist", "page", "render-links.js"), "utf8")
    const workersJs = readFileSync(join(PACKAGE_ROOT, "dist", "page", "render-workers-strip.js"), "utf8")
    const overviewJs = readFileSync(join(PACKAGE_ROOT, "dist", "page", "render-overview.js"), "utf8")
    const relationJs = readFileSync(join(PACKAGE_ROOT, "dist", "page", "live-task-relation.js"), "utf8")

    assert.match(linksJs, /noopener noreferrer/)
    assert.match(linksJs, /_blank/)
    assert.match(linksJs, /stopPropagation/)
    assert.match(workersJs, /overviewSection\s*=\s*"workers"/)
    assert.match(workersJs, /partitionWorkers/)
    assert.match(overviewJs, /renderIdleWorkersDisclosure/)
    assert.match(overviewJs, /renderRunningWorkerRow/)
    assert.match(relationJs, /matchWorkerForTask/)

    const combined = [linksJs, workersJs, overviewJs, relationJs].join("\n")
    assert.doesNotMatch(combined, /forgejo/i, "public rattorney UI must not couple to a specific git forge")
    assert.match(workersJs, /worker/i, "worker cards must use generic worker wording")

    // Verify helper exports work cleanly
    const built = buildWorkersOverview([], [], Date.now())
    assert.equal(built.readOnly, true)
    assert.deepEqual(built.workers, [])
    const ov = buildTaskOverview([], {}, Date.now(), "workstation")
    assert.equal(ov.tasks.length, 0)
    const fakeTask = {
      id: "task:2026-12-31T00-00-00-000Z-demo",
      schemaVersion: 1,
      type: "task" as const,
      title: "Demo",
      status: "open" as const,
      project: "demo",
      blockedBy: [],
      verification: [],
      notes: [],
      commits: [],
      requestIds: [],
      body: "",
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    }
    const detail = buildTaskDetail(fakeTask, [fakeTask], Date.now())
    assert.equal(detail.task.links, undefined)
  })

  it("unifies external workers into Overview Needs you now (degraded/stale), Running now (running), and quiet idle disclosure (SRQ-RAT-231)", async () => {
    const makeNode = (tagName: string) => {
      const node: Record<string, unknown> = {
        tagName: tagName.toUpperCase(),
        className: "",
        textContent: "",
        open: false,
        hidden: false,
        dataset: {} as Record<string, string>,
        attributes: {} as Record<string, string>,
        children: [] as unknown[],
        get childElementCount() { return (this.children as Array<Record<string, unknown>>).filter((c) => c.tagName !== "#TEXT").length },
        appendChild(c: unknown) { (this.children as unknown[]).push(c); return c },
        replaceChildren(...c: unknown[]) { this.children = [...c] },
        setAttribute(k: string, v: string) { (this.attributes as Record<string, string>)[k] = v },
        addEventListener() {},
      }
      return node
    }
    const flat = (n: Record<string, unknown>): Array<Record<string, unknown>> => [
      n,
      ...((n.children as Array<Record<string, unknown>>) ?? []).flatMap(flat),
    ]
    const flatTxt = (n: Record<string, unknown>): string => flat(n).map((x) => String(x.textContent ?? "")).join(" ")
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (text: string) => Object.assign(makeNode("#TEXT"), { textContent: text }),
    }
    try {
      const nowMs = Date.parse("2026-12-30T10:00:00.000Z")
      const workersMod = await import(new URL("../page/render-workers-strip.js", import.meta.url).href)
      const overviewMod = await import(new URL("../page/render-overview.js", import.meta.url).href)

      assert.deepEqual(workersMod.partitionWorkers([]), { alerting: [], running: [], idle: [] })
      assert.equal(workersMod.renderIdleWorkersDisclosure([], nowMs, { onSelectTask: () => {} }), undefined)

      const idleWorker = {
        id: "w-idle",
        label: "Runner Idle",
        state: "idle" as const,
        stale: false,
        heartbeatAt: "2026-12-30T09:59:30.000Z",
        effectiveStaleAfterSeconds: 300,
      }
      const runningWorker = {
        id: "w-run",
        label: "Runner Active",
        host: "build-node",
        state: "running" as const,
        stale: false,
        summary: "Building release bundle",
        heartbeatAt: "2026-12-30T09:59:50.000Z",
        effectiveStaleAfterSeconds: 300,
      }
      const staleWorker = {
        id: "w-stale",
        label: "Runner Stale",
        host: "edge-node",
        state: "running" as const,
        stale: true,
        summary: "Heartbeat lost",
        heartbeatAt: "2026-12-30T09:30:00.000Z",
        effectiveStaleAfterSeconds: 300,
      }

      const container = makeNode("section")
      overviewMod.renderOverviewView(
        container,
        {
          overview: null,
          live: null,
          incidents: null,
          quotapus: null,
          workers: [idleWorker, runningWorker, staleWorker],
          nowMs,
        },
        {
          onSelectTask: () => {}, onLaunchTask: () => {}, onHandBackTask: () => {}, onSelectLiveRequest: () => {},
          onLoadSession: () => {}, onResumeSession: () => {}, onSelectIncident: () => {},
          onOpenLiveAttention: () => {}, onOpenLiveWorkspace: () => {}, onOpenTasksFilter: () => {},
          onSwitchView: () => {}, onOpenBackend: () => {}, onOpenQuotapus: () => {},
        },
      )

      const all = flat(container)
      const copperHeads = all.filter((n) => String(n.className).includes("lc-section-head is-copper"))
      assert.deepEqual(copperHeads.map((n) => n.textContent), ["Needs your action", "Running now", "Last closed", "Ready to start"], "no separate standalone Workers copper section")

      const alertRow = all.find((n) => (n.dataset as Record<string, string>).attentionKind === "worker")
      assert.ok(
        alertRow &&
          String(alertRow.className).includes("lc-rat-activity") &&
          (alertRow.dataset as Record<string, string>).kind === "worker" &&
          (alertRow.dataset as Record<string, string>).tone === "bad" &&
          flatTxt(alertRow).includes("Runner Stale"),
      )

      const runningSection = all.find((n) => (n.dataset as Record<string, string>).overviewSection === "running")!
      const runWorkerRow = flat(runningSection).find((n) => (n.dataset as Record<string, string>).runningKind === "worker")
      assert.ok(runWorkerRow && flatTxt(runWorkerRow).includes("Runner Active"))

      const idleFold = flat(runningSection).find((n) => (n.dataset as Record<string, string>).workersFolded === "1")
      assert.ok(idleFold && idleFold.tagName === "DETAILS" && idleFold.open === false)
      assert.match(flatTxt(idleFold), /Idle external worker \(1\) · Runner Idle · heartbeat/)

      assert.equal(
        overviewMod.computeOverviewAttentionCounts({ overview: null, liveNeedsAttention: 1, activeIncidents: 0, degradedWorkers: 1 }).active,
        2,
      )
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
