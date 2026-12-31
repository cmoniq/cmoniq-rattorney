import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  buildSuperviseTasks,
  buildTaskDetail,
  buildTaskOverview,
  classifyTask,
  classifyTasks,
  handleRattorneyMcpRequest,
  loadPredecessorClosure,
  MemoryStore,
  RequestContractEngine,
  startRattorneyUiServer,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
  type Task,
  type TaskOverviewResponse,
  type TaskStatus,
} from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const AT = new Date("2026-12-29T16:00:00.000Z")
const AT_MS = AT.getTime()

function makeRawTask(overrides: Partial<Task> & { id: string; title: string; project?: string }): Task {
  return {
    schemaVersion: 1,
    type: "task",
    status: "open",
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: AT.toISOString(),
    updatedAt: AT.toISOString(),
    ...overrides,
  }
}

describe("TST-RAT-208: canonical derived task classification (1A + 2A + 3A)", () => {
  it("distinguishes actionable open, dependency waiting, deadlocked, transitively blocked, vetoed, quota waiting, stale ongoing, backlog wake-up, and legacy closed", () => {
    const resolvedPred = makeRawTask({ id: "task:p-res", title: "Done pred", status: "resolved" })
    const droppedPred = makeRawTask({ id: "task:p-drp", title: "Dropped pred", status: "dropped", resolution: "dropped" })
    const manualBlocked = makeRawTask({ id: "task:manual-blk", title: "Stuck task", status: "blocked" })
    const openRoot = makeRawTask({ id: "task:open-root", title: "Actionable open", blockedBy: [resolvedPred.id] })
    const depWaiting = makeRawTask({ id: "task:dep-wait", title: "Waiting on open root", blockedBy: [openRoot.id] })
    const deadlocked = makeRawTask({ id: "task:deadlocked", title: "Blocked by dropped pred", blockedBy: [openRoot.id, droppedPred.id] })
    const directUpstreamBlocked = makeRawTask({ id: "task:up-1", title: "Waits on blocked", blockedBy: [manualBlocked.id] })
    const transitiveUpstreamBlocked = makeRawTask({ id: "task:up-2", title: "2-hop behind blocked", blockedBy: [directUpstreamBlocked.id] })
    const vetoedOpen = makeRawTask({
      id: "task:veto-open",
      title: "Vetoed open task",
      veto: { at: AT.toISOString(), reason: "Hold for review", by: "operator" },
    })
    const quotaWaiting = makeRawTask({
      id: "task:quota-wait",
      title: "Batch next week",
      batch: {
        model: "minimax-m3.1-flash",
        roomEstimate: 0.1,
        roomPlan: { kind: "next-week", writtenAt: AT.toISOString() },
      },
    })
    const quotaReady = makeRawTask({
      id: "task:quota-ready",
      title: "Batch active window",
      batch: {
        model: "minimax-m3.1-flash",
        roomEstimate: 0.1,
        roomPlan: {
          kind: "windows",
          windows: [{ start: "2026-12-29T15:00:00.000Z", end: "2026-12-29T20:00:00.000Z" }],
          writtenAt: AT.toISOString(),
        },
      },
    })
    const liveOngoing = makeRawTask({
      id: "task:live-ongoing",
      title: "Live claimed",
      status: "ongoing",
      claim: {
        sessionId: "ses_live",
        claimedAt: "2026-12-29T15:45:00.000Z",
        leaseExpiresAt: "2026-12-29T16:30:00.000Z",
        attempt: 1,
      },
    })
    const staleOngoing = makeRawTask({
      id: "task:stale-ongoing",
      title: "Expired lease WIP",
      status: "ongoing",
      claim: {
        sessionId: "ses_old",
        claimedAt: "2026-12-28T10:00:00.000Z",
        leaseExpiresAt: "2026-12-28T10:30:00.000Z",
        attempt: 1,
      },
    })
    const backlogWake = makeRawTask({
      id: "task:backlog-wake",
      title: "Deferred reminder",
      status: "backlog",
      wakeUp: { after: "2027-01-08" },
    })
    const legacyClosed = makeRawTask({
      id: "task:legacy-closed",
      title: "Legacy closed",
      status: "closed" as TaskStatus,
    })
    const legacyWontDo = makeRawTask({
      id: "task:legacy-wontdo",
      title: "Legacy wont-do",
      status: "wont-do" as TaskStatus,
    })

    const all = [
      resolvedPred,
      droppedPred,
      manualBlocked,
      openRoot,
      depWaiting,
      deadlocked,
      directUpstreamBlocked,
      transitiveUpstreamBlocked,
      vetoedOpen,
      quotaWaiting,
      quotaReady,
      liveOngoing,
      staleOngoing,
      backlogWake,
      legacyClosed,
      legacyWontDo,
    ]
    const classified = classifyTasks(all, undefined, AT_MS)

    assert.equal(classified.get(openRoot.id)?.effectiveStatus, "open")
    assert.deepEqual(classified.get(openRoot.id)?.holdReasons, [])
    assert.equal(classified.get(openRoot.id)?.isReady, true)

    assert.equal(classified.get(depWaiting.id)?.effectiveStatus, "waiting")
    assert.deepEqual(classified.get(depWaiting.id)?.holdReasons, ["predecessors"])
    assert.equal(classified.get(depWaiting.id)?.unresolvedBlockersCount, 1)
    assert.equal(classified.get(depWaiting.id)?.isReady, false)

    assert.equal(classified.get(deadlocked.id)?.effectiveStatus, "blocked")
    assert.deepEqual(classified.get(deadlocked.id)?.holdReasons, ["deadlocked-predecessor", "predecessors"])
    assert.equal(classified.get(deadlocked.id)?.deadlockedBlockersCount, 1)

    assert.equal(classified.get(directUpstreamBlocked.id)?.effectiveStatus, "blocked")
    assert.deepEqual(classified.get(directUpstreamBlocked.id)?.holdReasons, ["blocked-predecessor"])
    assert.equal(classified.get(transitiveUpstreamBlocked.id)?.effectiveStatus, "blocked")
    assert.deepEqual(classified.get(transitiveUpstreamBlocked.id)?.holdReasons, ["blocked-predecessor"])

    assert.equal(classified.get(vetoedOpen.id)?.effectiveStatus, "blocked")
    assert.deepEqual(classified.get(vetoedOpen.id)?.holdReasons, ["vetoed"])
    assert.equal(classified.get(vetoedOpen.id)?.isReady, false)

    assert.equal(classified.get(quotaWaiting.id)?.effectiveStatus, "waiting")
    assert.deepEqual(classified.get(quotaWaiting.id)?.holdReasons, ["quota-window"])
    assert.equal(classified.get(quotaReady.id)?.effectiveStatus, "open")
    assert.deepEqual(classified.get(quotaReady.id)?.holdReasons, [])

    // Option 3A: expired-lease ongoing stays in ongoing with stale-lease while remaining ready/reclaimable.
    assert.equal(classified.get(liveOngoing.id)?.effectiveStatus, "ongoing")
    assert.equal(classified.get(liveOngoing.id)?.claimActive, true)
    assert.equal(classified.get(liveOngoing.id)?.leaseExpired, false)
    assert.deepEqual(classified.get(liveOngoing.id)?.holdReasons, [])

    assert.equal(classified.get(staleOngoing.id)?.effectiveStatus, "ongoing")
    assert.equal(classified.get(staleOngoing.id)?.claimActive, false)
    assert.equal(classified.get(staleOngoing.id)?.leaseExpired, true)
    assert.deepEqual(classified.get(staleOngoing.id)?.holdReasons, ["stale-lease"])
    assert.equal(classified.get(staleOngoing.id)?.isReady, true)

    assert.equal(classified.get(backlogWake.id)?.effectiveStatus, "backlog")
    assert.deepEqual(classified.get(backlogWake.id)?.holdReasons, ["wake-up"])

    assert.equal(classified.get(legacyClosed.id)?.effectiveStatus, "closed")
    assert.equal(classified.get(legacyWontDo.id)?.effectiveStatus, "closed")

    // Overview counts separate active vs closed accurately (legacy closed do not inflate active).
    const overview = buildTaskOverview(all, {}, AT_MS)
    assert.equal(overview.counts.terminal, 4) // resolved, dropped, legacy closed, legacy wont-do
    assert.equal(overview.counts.active, all.length - 4)
    assert.equal(
      overview.counts.byEffectiveStatus.blocked +
        overview.counts.byEffectiveStatus.ongoing +
        overview.counts.byEffectiveStatus.open +
        overview.counts.byEffectiveStatus.waiting +
        overview.counts.byEffectiveStatus.backlog,
      overview.counts.active,
    )
    assert.equal(overview.counts.byEffectiveStatus.open, 2) // openRoot + quotaReady
    assert.equal(overview.counts.byEffectiveStatus.waiting, 2) // depWaiting + quotaWaiting
    assert.equal(overview.counts.byEffectiveStatus.blocked, 5) // manual, deadlocked, up-1, up-2, vetoedOpen
    assert.equal(overview.counts.byEffectiveStatus.ongoing, 2) // live + stale
    assert.equal(overview.counts.byEffectiveStatus.backlog, 1)
    assert.equal(overview.counts.staleLease, 1)
    assert.equal(overview.counts.vetoed, 1)
    assert.equal(overview.tasks.find((t) => t.id === vetoedOpen.id)?.veto?.reason, "Hold for review")

    const detail = buildTaskDetail(deadlocked, all, AT_MS)
    assert.equal(detail.task.effectiveStatus, "blocked")
    assert.deepEqual(detail.task.holdReasons, ["deadlocked-predecessor", "predecessors"])
    assert.equal(detail.task.deadlockedBlockersCount, 1)
  })

  it("handles cyclic blockedBy references safely without infinite recursion", () => {
    const a = makeRawTask({ id: "task:cyc-a", title: "Cycle A", blockedBy: ["task:cyc-b"] })
    const b = makeRawTask({ id: "task:cyc-b", title: "Cycle B", blockedBy: ["task:cyc-a"] })
    const byId = new Map([
      [a.id, a],
      [b.id, b],
    ])
    const resA = classifyTask(a, byId, AT_MS)
    const resB = classifyTask(b, byId, AT_MS)
    assert.equal(resA.effectiveStatus, "blocked")
    assert.ok(resA.holdReasons.includes("deadlocked-predecessor"))
    assert.equal(resB.effectiveStatus, "blocked")
    assert.ok(resB.holdReasons.includes("deadlocked-predecessor"))
  })

  it("loads cross-project predecessor closure and filters accurately across CLI, MCP, supervise, and UI API", async () => {
    const store = new MemoryStore()
    await store.init()
    const engine = new WorkEngine(store)

    const boardBlocked = await engine.createTask({
      id: "task:board-blocked",
      project: "board",
      title: "Board manual block",
      status: "blocked",
      now: AT,
    })
    assert.equal(boardBlocked.ok, true)

    const alphaReady = await engine.createTask({
      id: "task:alpha-ready",
      project: "alpha",
      title: "Alpha actionable",
      status: "open",
      now: AT,
    })
    assert.equal(alphaReady.ok, true)

    const alphaWaiting = await engine.createTask({
      id: "task:alpha-waiting",
      project: "alpha",
      title: "Alpha waits on ready",
      status: "open",
      blockedBy: ["task:alpha-ready"],
      now: AT,
    })
    assert.equal(alphaWaiting.ok, true)

    const alphaBehindBlocked = await engine.createTask({
      id: "task:alpha-behind-board",
      project: "alpha",
      title: "Alpha waits on board blocked",
      status: "open",
      blockedBy: ["task:board-blocked"],
      now: AT,
    })
    assert.equal(alphaBehindBlocked.ok, true)

    // Predecessor closure pulls cross-project board task instead of misclassifying it as missing/deadlocked.
    const alphaOnly = await engine.listTasks({ project: "alpha" })
    const closure = await loadPredecessorClosure(store, alphaOnly)
    assert.equal(closure.has("task:board-blocked"), true)
    const classifiedAlpha = classifyTasks(alphaOnly, closure, AT_MS)
    assert.equal(classifiedAlpha.get("task:alpha-behind-board")?.effectiveStatus, "blocked")
    assert.deepEqual(classifiedAlpha.get("task:alpha-behind-board")?.holdReasons, ["blocked-predecessor"])

    // CLI --effective filtering & loud refusal on unknown values
    const cliOpen = await runCliCapture(["task", "list", "--project", "alpha", "--effective", "open"], store)
    assert.equal(cliOpen.code, 0, cliOpen.err)
    const cliOpenItems = JSON.parse(cliOpen.out) as Array<{ id: string; effectiveStatus: string }>
    assert.deepEqual(
      cliOpenItems.map((t) => [t.id, t.effectiveStatus]),
      [["task:alpha-ready", "open"]],
    )

    const cliWaiting = await runCliCapture(["task", "list", "--project", "alpha", "--effective", "waiting"], store)
    assert.equal(cliWaiting.code, 0, cliWaiting.err)
    const cliWaitingItems = JSON.parse(cliWaiting.out) as Array<{ id: string; effectiveStatus: string; holdReasons: string[] }>
    assert.deepEqual(
      cliWaitingItems.map((t) => [t.id, t.effectiveStatus, t.holdReasons]),
      [["task:alpha-waiting", "waiting", ["predecessors"]]],
    )

    const cliBlocked = await runCliCapture(["task", "list", "--project", "alpha", "--effective", "blocked"], store)
    assert.equal(cliBlocked.code, 0, cliBlocked.err)
    const cliBlockedItems = JSON.parse(cliBlocked.out) as Array<{ id: string; effectiveStatus: string; holdReasons: string[] }>
    assert.deepEqual(
      cliBlockedItems.map((t) => [t.id, t.effectiveStatus, t.holdReasons]),
      [["task:alpha-behind-board", "blocked", ["blocked-predecessor"]]],
    )

    const cliBad = await runCliCapture(["task", "list", "--effective", "nonsense"], store)
    assert.equal(cliBad.code, 2)
    assert.match(cliBad.err, /nonsense/)

    const cliShowMd = await runCliCapture(["task", "show", "task:alpha-behind-board", "--md"], store)
    assert.equal(cliShowMd.code, 0, cliShowMd.err)
    assert.match(cliShowMd.out, /- effective status: blocked/)
    assert.match(cliShowMd.out, /- hold reasons: blocked-predecessor/)

    // MCP list_tasks(effectiveStatus) + get_task
    const deps: RattorneyMcpDeps = {
      engine: new RequestContractEngine(store),
      store,
      work: engine,
      defaultSession: "ses_cls",
    }
    const callMcp = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const resp = (await handleRattorneyMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        deps,
      )) as JsonRpcResponse
      return (resp.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
    }

    const mcpOpen = JSON.parse(await callMcp("list_tasks", { project: "alpha", effectiveStatus: "open" })) as Array<{ id: string }>
    assert.deepEqual(mcpOpen.map((t) => t.id), ["task:alpha-ready"])

    const mcpBlocked = JSON.parse(await callMcp("list_tasks", { project: "alpha", effectiveStatus: "blocked" })) as Array<{ id: string; holdReasons: string[] }>
    assert.deepEqual(mcpBlocked.map((t) => [t.id, t.holdReasons]), [["task:alpha-behind-board", ["blocked-predecessor"]]])

    const mcpBad = await callMcp("list_tasks", { effectiveStatus: "bogus" })
    assert.match(mcpBad, /Unknown effectiveStatus "bogus"/)

    // Supervise view
    const supWaiting = await buildSuperviseTasks(store, { project: "alpha", effectiveStatuses: ["waiting"], now: AT })
    assert.deepEqual(
      supWaiting.tasks.map((t) => [t.id, t.effectiveStatus, t.holdReasons]),
      [["task:alpha-waiting", "waiting", ["predecessors"]]],
    )

    // UI HTTP server /api/tasks?effective=
    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, now: () => AT_MS })
    try {
      const uiOpen = (await (await fetch(`${server.url}api/tasks?project=alpha&effective=open`)).json()) as TaskOverviewResponse
      assert.deepEqual(uiOpen.tasks.map((t) => t.id), ["task:alpha-ready"])

      const uiWaiting = (await (await fetch(`${server.url}api/tasks?project=alpha&effective=waiting`)).json()) as TaskOverviewResponse
      assert.deepEqual(uiWaiting.tasks.map((t) => t.id), ["task:alpha-waiting"])

      const uiBad = await fetch(`${server.url}api/tasks?effective=bogus`)
      assert.equal(uiBad.status, 400)
    } finally {
      await server.close()
    }

    // Browser filters module parses ?effective= and filters cleanly
    const filtersUrl = pathToFileURL(join(PACKAGE_ROOT, "dist", "page", "filters.js")).href
    const filters = (await import(filtersUrl)) as {
      readFilterStateFromUrl(search: string): { effectiveStatuses: Set<string>; activeOnly: boolean }
      filterAndSortTasks(items: readonly unknown[], state: unknown, nowMs: number): Array<{ id: string }>
    }
    const overview = buildTaskOverview(await engine.listTasks(), {}, AT_MS)
    const openFilter = filters.readFilterStateFromUrl("?effective=open")
    assert.equal(openFilter.effectiveStatuses.has("open"), true)
    assert.deepEqual(
      filters.filterAndSortTasks(overview.tasks, openFilter, AT_MS).map((t) => t.id),
      ["task:alpha-ready"],
    )
    const waitingFilter = filters.readFilterStateFromUrl("?effective=waiting")
    assert.deepEqual(
      filters.filterAndSortTasks(overview.tasks, waitingFilter, AT_MS).map((t) => t.id),
      ["task:alpha-waiting"],
    )
  })
})
