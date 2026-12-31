import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  applyApprovedDecision,
  buildSuperviseTasks,
  buildTaskDetail,
  buildTaskOverview,
  classifyTask,
  classifyTasks,
  createWorkHttpClient,
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  MemoryStore,
  RATTORNEY_MCP_TOOLS,
  RequestContractEngine,
  startRattorneyHttpServer,
  startRattorneyUiServer,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyHttpServer,
  type RattorneyMcpDeps,
  type SuperviseTasksView,
  type SuperviseTaskView,
  type TaskDetailResponse,
  type TaskOverviewResponse,
} from "../src/index.js"
import { schemaRefuses } from "./json-schema-lite.js"
import { runCliCapture } from "./work-cli-helpers.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const FULL_KEY = "full-key-handoff-test-01"
const SUP_READ_KEY = "sup-read-key-handoff-test-02"
const SUP_KEY = "sup-write-key-handoff-test-03"
const TEST_CATALOG = {
  focusProfiles: { "batch-implement": ["domain:general-development"] },
  abilities: ["domain:general-development", "domain:testing-and-reliability"],
}

function mcpSchema(name: string): Record<string, unknown> {
  const tool = RATTORNEY_MCP_TOOLS.find((entry) => entry.name === name)
  assert.ok(tool, `MCP server exposes ${name}`)
  return tool.inputSchema as unknown as Record<string, unknown>
}

function parseMarkedJson<T>(raw: string): T {
  return JSON.parse(raw.split("\n").filter((l) => !l.startsWith("Informative note to all agents:")).join("\n").trim()) as T
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>): Promise<string> {
  const resp = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  if (resp.error) return `ERROR(${resp.error.code}): ${resp.error.message}`
  return (resp.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
}

async function httpCall(
  server: RattorneyHttpServer,
  path: string,
  options: { key?: string; method?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (options.key) headers.Authorization = `Bearer ${options.key}`
  if (options.body !== undefined) headers["Content-Type"] = "application/json"
  return await fetch(`${server.url}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
}

describe("TST-RAT-210: structured task handoff validation, atomic release, clearing, and history (WF-RAT-06)", () => {
  it("validates every field strictly and refuses malformed handoffs across engine, schema, CLI, and MCP", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const now = new Date("2026-12-29T18:00:00.000Z")

    for (const bad of [
      { to: "bot", summary: "ok" },
      { to: "agent", summary: "x".repeat(241) },
      { to: "agent", summary: "ok", host: "bad host" },
      { to: "agent", summary: "ok", extra: "nope" },
    ]) {
      assert.equal(schemaRefuses(mcpSchema("create_task"), { title: "Bad", project: "rattorney", handoff: bad }), true)
    }
    assert.equal(schemaRefuses(mcpSchema("update_task"), { id: "t-123456", handoff: null }), false)

    const badCases: Array<{ label: string; handoff: unknown; match: RegExp }> = [
      { label: "unknown field", handoff: { to: "agent", summary: "ok", extra: true }, match: /extra/ },
      { label: "engine-owned at field", handoff: { to: "agent", summary: "ok", at: now.toISOString() }, match: /at/ },
      { label: "bad actor", handoff: { to: "bot", summary: "ok" }, match: /handoff\.to/ },
      { label: "blank summary", handoff: { to: "agent", summary: "   " }, match: /handoff\.summary/ },
      { label: "overlong summary", handoff: { to: "agent", summary: "a".repeat(241) }, match: /241 characters/ },
      { label: "blank host", handoff: { to: "agent", summary: "ok", host: "   " }, match: /handoff\.host/ },
      { label: "whitespace host", handoff: { to: "agent", summary: "ok", host: "host one" }, match: /whitespace/ },
      { label: "overlong host", handoff: { to: "agent", summary: "ok", host: "h".repeat(65) }, match: /65 characters/ },
      { label: "invalid calendar date", handoff: { to: "agent", summary: "ok", after: "2026-02-30" }, match: /handoff\.after/ },
      { label: "timezone-less timestamp", handoff: { to: "agent", summary: "ok", after: "2026-12-29T22:22:18" }, match: /timezone/ },
      { label: "impossible hour", handoff: { to: "agent", summary: "ok", after: "2026-12-29T25:00:00Z" }, match: /handoff\.after/ },
      { label: "impossible offset", handoff: { to: "agent", summary: "ok", after: "2026-12-29T10:00:00+25:00" }, match: /handoff\.after/ },
    ]
    for (const tc of badCases) {
      const res = await work.createTask({ project: "rattorney", title: `Case ${tc.label}`, handoff: tc.handoff as never, now })
      assert.equal(res.ok, false, `expected refusal for ${tc.label}`)
      assert.match(res.detail ?? "", tc.match, `expected detail match for ${tc.label}`)
      assert.ok((res.violations?.length ?? 0) >= 1, `expected structured violation for ${tc.label}`)
    }

    const boundary = await work.createTask({
      id: "task:handoff-boundary",
      project: "rattorney",
      title: "Boundary handoff",
      handoff: {
        to: "agent",
        summary: `  ${"s".repeat(240)}  `,
        host: `  Host-Upper-${"x".repeat(53)}  `,
        after: "2026-12-30T01:00:00+02:00",
      },
      sessionId: "ses_creator",
      now,
    })
    assert.equal(boundary.ok, true, boundary.detail)
    assert.equal(boundary.value!.handoff?.summary.length, 240)
    assert.equal(boundary.value!.handoff?.host, `Host-Upper-${"x".repeat(53)}`)
    assert.equal(boundary.value!.handoff?.after, "2026-12-30T01:00:00+02:00")
    assert.equal(boundary.value!.handoff?.at, now.toISOString())
    assert.equal(boundary.value!.handoff?.fromSession, "ses_creator")

    const closed = await work.createTask({ id: "task:handoff-closed", project: "rattorney", title: "Done", now })
    assert.equal(closed.ok, true)
    assert.equal((await work.closeTask({ taskId: closed.value!.id, resolution: "dropped", now })).ok, true)
    assert.match((await work.updateTask(closed.value!.id, { handoff: { to: "agent", summary: "Late" } }, { now })).detail ?? "", /terminal/)
    assert.match((await work.handoffTask({ taskId: closed.value!.id, handoff: { to: "agent", summary: "Late" }, now })).detail ?? "", /terminal/)

    const cliBadTz = await runCliCapture(
      ["task", "handoff", "task:handoff-boundary", "--to", "agent", "--summary", "Check", "--after", "2026-12-30T10:00:00"],
      store,
    )
    assert.equal(cliBadTz.code, 2)
    assert.match(cliBadTz.err, /timezone/)

    const cliConflict = await runCliCapture(["task", "update", "task:handoff-boundary", "--clear-handoff", "--handoff-to", "human"], store)
    assert.equal(cliConflict.code, 2)
    assert.match(cliConflict.err, /--clear-handoff/)

    const cliClear = await runCliCapture(["task", "update", "task:handoff-boundary", "--clear-handoff"], store)
    assert.equal(cliClear.code, 0, cliClear.err)
    assert.equal((await work.getTask("task:handoff-boundary"))?.handoff, undefined)
  })

  it("atomically hands off, appends repeat-folded handoff note, releases claim + focus step, clears on claim/close, and records versions/diff", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "rattorney-handoff-focus-"))
    try {
      const env = { HOME: tmpHome, XDG_CONFIG_HOME: join(tmpHome, "cfg"), XDG_STATE_HOME: join(tmpHome, "state") }
      const published: Array<{ session: string; unloaded?: boolean }> = []
      const store = new MemoryStore()
      const work = new WorkEngine(store, undefined, {
        env,
        readCatalog: () => TEST_CATALOG,
        publishFocus: async (session, state) => { published.push({ session, unloaded: state.unloaded }) },
      })
      const [t0, t1, t2, t3, t4, t5] = [0, 5, 10, 15, 20, 25].map((m) => new Date(`2026-12-29T18:${String(m).padStart(2, "0")}:00.000Z`))

      assert.equal((await work.createTask({
        id: "task:handoff-lifecycle",
        project: "rattorney",
        title: "Lifecycle handoff task",
        taskFocus: [{ label: "Implement", profile: "batch-implement" }],
        now: t0,
      })).ok, true)

      const claimed = await work.claimTask({ taskId: "task:handoff-lifecycle", sessionId: "ses_a", leaseMs: 30 * 60_000, now: t1 })
      assert.equal(claimed.ok, true, claimed.detail)
      assert.equal(claimed.value!.taskFocus?.[0]?.status, "active")

      const foreign = await work.handoffTask({
        taskId: "task:handoff-lifecycle",
        sessionId: "ses_intruder",
        handoff: { to: "agent", summary: "Steal handoff" },
        now: t2,
      })
      assert.equal(foreign.ok, false)
      assert.equal(foreign.reason, "fenced")

      const handedOff = await work.releaseTask({
        taskId: "task:handoff-lifecycle",
        sessionId: "ses_a",
        handoff: { to: "agent", host: "workstation-b", after: "2026-12-29T18:12:00Z", summary: "Verify live logs on build-host and close." },
        note: "Detailed verification instructions: inspect live logs then close.",
        now: t2,
      })
      assert.equal(handedOff.ok, true, handedOff.detail)
      const hTask = handedOff.value!
      assert.equal(hTask.status, "open")
      assert.equal(hTask.claim?.leaseExpiresAt, t2.toISOString())
      assert.equal(hTask.claim?.attempt, 1)
      assert.equal(hTask.taskFocus?.[0]?.status, "pending")
      assert.equal(published[published.length - 1]?.unloaded, true)
      assert.deepEqual(hTask.handoff, {
        to: "agent",
        host: "workstation-b",
        after: "2026-12-29T18:12:00Z",
        summary: "Verify live logs on build-host and close.",
        at: t2.toISOString(),
        fromSession: "ses_a",
      })
      assert.equal(hTask.notes.length, 1)
      assert.equal(hTask.notes[0]?.kind, "handoff")
      assert.equal(hTask.notes[0]?.text, "Detailed verification instructions: inspect live logs then close.")

      // Handoff on unclaimed open task falls back to summary and repeat-folds per SRQ-RAT-189.
      const second = await work.handoffTask({
        taskId: "task:handoff-lifecycle",
        sessionId: "ses_a",
        handoff: { to: "agent", host: "workstation-b", summary: "Detailed verification instructions: inspect live logs then close." },
        now: t3,
      })
      assert.equal(second.ok, true, second.detail)
      assert.equal(second.value!.notes.length, 1)
      assert.equal(second.value!.notes[0]?.count, 2)
      assert.equal(second.value!.notes[0]?.lastRepeatAt, t3.toISOString())

      // Reclaiming clears active handoff while keeping notes[] and versions[].
      const reclaimed = await work.claimTask({ taskId: "task:handoff-lifecycle", sessionId: "ses_b", now: t4 })
      assert.equal(reclaimed.ok, true, reclaimed.detail)
      assert.equal(reclaimed.value!.handoff, undefined)
      assert.equal(reclaimed.value!.notes.length, 1)

      // Closing clears active handoff while keeping notes and versions.
      assert.equal((await work.handoffTask({
        taskId: "task:handoff-lifecycle",
        sessionId: "ses_b",
        handoff: { to: "human", summary: "Confirm deployment" },
        now: t4,
      })).ok, true)
      const closed = await work.closeTask({ taskId: "task:handoff-lifecycle", resolution: "dropped", sessionId: "ses_b", now: t5 })
      assert.equal(closed.ok, true, closed.detail)
      assert.equal(closed.value!.handoff, undefined)
      assert.equal(closed.value!.notes.length, 2)

      const diffCli = await runCliCapture(["task", "show", "task:handoff-lifecycle", "--diff", "--since", t1.toISOString()], store)
      assert.equal(diffCli.code, 0, diffCli.err)
      assert.match(diffCli.out, /"handoff"/)

      const histCli = await runCliCapture(["task", "history", "task:handoff-lifecycle", "--md"], store)
      assert.equal(histCli.code, 0, histCli.err)
      assert.match(histCli.out, /- handoff: to=agent host=workstation-b/)
      assert.match(histCli.out, /- handoff: to=human — Confirm deployment/)
    } finally {
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})

describe("TST-RAT-211 & TST-RAT-208: classification, readiness, claim gating, filters, surfacing, and narrow-token parity", () => {
  it("classifies future after as waiting (handoff-wait), due human handoff as blocked (human-handoff, 2A), gates claims unless ignoreHandoff, and flips at after", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const beforeDue = new Date("2026-12-29T20:00:00.000Z")
    const atDue = new Date("2026-12-29T22:00:00.000Z")
    const dateBefore = new Date("2026-12-30T23:59:59.000Z")
    const dateAt = new Date("2026-12-31T00:00:00.000Z")

    for (const input of [
      { id: "task:future-agent", title: "Wait 22:00Z", handoff: { to: "agent" as const, host: "workstation-b", after: "2026-12-29T22:00:00Z", summary: "Verify 24h logs." } },
      { id: "task:future-human", title: "Human login Dec 31", handoff: { to: "human" as const, after: "2026-12-31", summary: "Sign in to portal." } },
      { id: "task:due-human", title: "Approve creds", handoff: { to: "human" as const, host: "workstation-a", summary: "Interactive login." } },
      { id: "task:behind-human", title: "After human", blockedBy: ["task:due-human"] },
      { id: "task:due-agent-b", title: "Host-b script", handoff: { to: "agent" as const, host: "workstation-b", summary: "Run host-b check." } },
      { id: "task:plain-open", title: "Any-host task" },
    ]) {
      assert.equal((await work.createTask({ project: "rattorney", now: beforeDue, ...input })).ok, true)
    }

    const all = await work.listTasks()
    const clsBefore = classifyTasks(all, undefined, beforeDue.getTime())
    assert.equal(clsBefore.get("task:future-agent")?.effectiveStatus, "waiting")
    assert.deepEqual(clsBefore.get("task:future-agent")?.holdReasons, ["handoff-wait"])
    assert.equal(clsBefore.get("task:future-agent")?.isReady, false)

    assert.equal(clsBefore.get("task:future-human")?.effectiveStatus, "waiting")
    assert.deepEqual(clsBefore.get("task:future-human")?.holdReasons, ["handoff-wait", "human-handoff"])
    assert.equal(clsBefore.get("task:future-human")?.isReady, false)

    // Decision 2A: due human handoff -> blocked/human-handoff + transitive blocked-predecessor
    assert.equal(clsBefore.get("task:due-human")?.effectiveStatus, "blocked")
    assert.deepEqual(clsBefore.get("task:due-human")?.holdReasons, ["human-handoff"])
    assert.equal(clsBefore.get("task:due-human")?.isReady, false)
    assert.equal(clsBefore.get("task:behind-human")?.effectiveStatus, "blocked")
    assert.deepEqual(clsBefore.get("task:behind-human")?.holdReasons, ["blocked-predecessor"])

    assert.equal(clsBefore.get("task:due-agent-b")?.effectiveStatus, "open")
    assert.deepEqual(clsBefore.get("task:due-agent-b")?.holdReasons, [])
    assert.equal(clsBefore.get("task:due-agent-b")?.isReady, true)

    // Auto-flip at 22:00Z and at 00:00:00.000Z for YYYY-MM-DD
    const clsAtDue = classifyTasks(all, undefined, atDue.getTime())
    assert.equal(clsAtDue.get("task:future-agent")?.effectiveStatus, "open")
    assert.equal(clsAtDue.get("task:future-agent")?.isReady, true)
    const futureHuman = (await work.getTask("task:future-human"))!
    assert.equal(classifyTask(futureHuman, undefined, dateBefore.getTime()).effectiveStatus, "waiting")
    assert.equal(classifyTask(futureHuman, undefined, dateAt.getTime()).effectiveStatus, "blocked")
    assert.deepEqual(classifyTask(futureHuman, undefined, dateAt.getTime()).holdReasons, ["human-handoff"])

    // Claim gating + no hard host block
    const claimFutureRefused = await work.claimTask({ taskId: "task:future-agent", sessionId: "ses_1", now: beforeDue })
    assert.equal(claimFutureRefused.ok, false)
    assert.match(claimFutureRefused.detail ?? "", /2026-12-29T22:00:00Z/)
    assert.match(claimFutureRefused.detail ?? "", /--ignore-handoff/)

    const claimHumanRefused = await work.claimTask({ taskId: "task:due-human", sessionId: "ses_1", now: beforeDue })
    assert.equal(claimHumanRefused.ok, false)
    assert.match(claimHumanRefused.detail ?? "", /human/)

    assert.equal((await work.claimTask({ taskId: "task:due-agent-b", sessionId: "ses_other", now: beforeDue })).ok, true)
    assert.equal((await work.releaseTask({
      taskId: "task:due-agent-b",
      sessionId: "ses_other",
      handoff: { to: "agent", host: "workstation-b", summary: "Run host-b check." },
      now: beforeDue,
    })).ok, true)

    // Host & handoffTo filtering (ready keeps unset or matching host; list matches exact host)
    assert.deepEqual((await work.listReadyTasks({ host: "workstation-a", now: beforeDue })).map((t) => t.id), ["task:plain-open"])
    assert.deepEqual(
      (await work.listReadyTasks({ host: "workstation-b", now: beforeDue })).map((t) => t.id).sort(),
      ["task:due-agent-b", "task:plain-open"],
    )
    assert.deepEqual((await work.listTasks({ handoffTo: "human" })).map((t) => t.id).sort(), ["task:due-human", "task:future-human"])
    assert.deepEqual((await work.listTasks({ host: "workstation-b" })).map((t) => t.id).sort(), ["task:due-agent-b", "task:future-agent"])

    const claimOverride = await work.claimTask({ taskId: "task:due-human", sessionId: "ses_ovr", ignoreHandoff: true, now: beforeDue })
    assert.equal(claimOverride.ok, true, claimOverride.detail)
    assert.equal(claimOverride.value!.handoff, undefined)
  })

  it("wires CLI, MCP, /supervise/*, rattorney ui, and preserves work-token 403 isolation", async () => {
    const store = new MemoryStore()
    const clock = { now: new Date(Date.now() + 60_000) }
    const work = new WorkEngine(store)

    const cliCreate = await runCliCapture(
      ["task", "create", "--project", "rattorney", "--title", "CLI handoff", "--handoff-to", "human", "--handoff-host", "workstation-a", "--handoff-summary", "Approve CLI change."],
      store,
    )
    assert.equal(cliCreate.code, 0, cliCreate.err)
    const createdSummary = parseMarkedJson<{ id: string; effectiveStatus: string; holdReasons: string[]; handoff?: { to: string; host?: string } }>(cliCreate.out)
    assert.equal(createdSummary.effectiveStatus, "blocked")
    assert.deepEqual(createdSummary.holdReasons, ["human-handoff"])
    assert.equal(createdSummary.handoff?.host, "workstation-a")

    assert.equal((await runCliCapture(["task", "claim", createdSummary.id, "--session", "ses_cli"], store)).code, 1)
    assert.equal((await runCliCapture(["task", "claim", createdSummary.id, "--session", "ses_cli", "--ignore-handoff"], store)).code, 0)

    const cliHandoff = await runCliCapture(
      ["task", "handoff", createdSummary.id, "--session", "ses_cli", "--to", "agent", "--host", "workstation-b", "--summary", "Run verification on workstation-b."],
      store,
    )
    assert.equal(cliHandoff.code, 0, cliHandoff.err)
    const handedSummary = JSON.parse(cliHandoff.out) as { status: string; handoff?: { to: string; host?: string; fromSession?: string } }
    assert.equal(handedSummary.status, "open")
    assert.equal(handedSummary.handoff?.host, "workstation-b")
    assert.equal(handedSummary.handoff?.fromSession, "ses_cli")

    const cliMd = await runCliCapture(["task", "show", createdSummary.id, "--md"], store)
    assert.equal(cliMd.code, 0, cliMd.err)
    assert.match(cliMd.out, /## Handoff/)
    assert.match(cliMd.out, /- host: workstation-b/)

    const cliListHost = await runCliCapture(["task", "list", "--host", "workstation-b", "--handoff-to", "agent"], store)
    assert.equal((JSON.parse(cliListHost.out) as unknown[]).length, 1)
    assert.equal((await runCliCapture(["task", "list", "--handoff-to", "robot"], store)).code, 2)
    assert.equal((await runCliCapture(["task", "list", "--host", "   "], store)).code, 2)
    assert.equal((await runCliCapture(["task", "ready", "--host", "bad host"], store)).code, 2)

    // MCP parity
    const deps: RattorneyMcpDeps = { engine: new RequestContractEngine(store), store, work, defaultSession: "ses_mcp" }
    const mcpCreated = parseMarkedJson<{ id: string; handoff?: { to: string; fromSession?: string } }>(
      await callMcp(deps, "create_task", { project: "rattorney", title: "MCP handoff", handoff: { to: "human", summary: "Review MCP output", host: "workstation-c" } }),
    )
    assert.equal(mcpCreated.handoff?.fromSession, "ses_mcp")
    assert.deepEqual((JSON.parse(await callMcp(deps, "list_tasks", { handoffTo: "human" })) as Array<{ id: string }>).map((t) => t.id), [mcpCreated.id])
    assert.match(await callMcp(deps, "list_tasks", { handoffTo: "alien" }), /Valid values: agent, human/)
    assert.match(await callMcp(deps, "list_ready_tasks", { host: "   " }), /Invalid host filter/)

    const mcpClaimed = JSON.parse(await callMcp(deps, "claim_task", { id: mcpCreated.id, ignoreHandoff: true })) as { status: string; handoff?: unknown }
    assert.equal(mcpClaimed.status, "ongoing")
    assert.equal(mcpClaimed.handoff, undefined)
    const mcpReleased = JSON.parse(await callMcp(deps, "release_task", {
      id: mcpCreated.id,
      handoff: { to: "agent", host: "workstation-c", summary: "Finish MCP work" },
      note: "Longer MCP handoff note.",
    })) as { status: string; handoff?: { host?: string } }
    assert.equal(mcpReleased.status, "open")
    assert.equal(mcpReleased.handoff?.host, "workstation-c")

    // HTTP /supervise/* parity + /work/* strict 403 isolation
    const httpServer = await startRattorneyHttpServer({
      store,
      token: FULL_KEY,
      superviseReadToken: SUP_READ_KEY,
      superviseToken: SUP_KEY,
      host: "127.0.0.1",
      port: 0,
      now: () => clock.now,
    })
    try {
      const supCreate = await httpCall(httpServer, "/supervise/tasks", {
        key: SUP_KEY,
        body: { project: "rattorney", title: "Supervise handoff", handoff: { to: "human", host: "workstation-d", summary: "Check alert" } },
      })
      assert.equal(supCreate.status, 201)
      const supTask = ((await supCreate.json()) as { task: SuperviseTaskView }).task
      assert.equal(supTask.effectiveStatus, "blocked")
      assert.deepEqual(supTask.holdReasons, ["human-handoff"])

      const supFiltered = (await (await httpCall(httpServer, "/supervise/tasks?handoffTo=human&host=workstation-d", { key: SUP_READ_KEY })).json()) as SuperviseTasksView
      assert.deepEqual(supFiltered.tasks.map((t) => t.id), [supTask.id])
      assert.equal((await httpCall(httpServer, "/supervise/tasks?handoffTo=invalid", { key: SUP_READ_KEY })).status, 400)
      assert.equal((await httpCall(httpServer, "/supervise/tasks?host=", { key: SUP_READ_KEY })).status, 400)

      assert.equal((await httpCall(httpServer, `/supervise/tasks/${deriveShortTaskId(supTask.id)}/claim`, { key: SUP_KEY, body: { sessionId: "ses_sup", ignoreHandoff: true } })).status, 200)
      const workToken = ((await (await httpCall(httpServer, "/work/tokens", { key: FULL_KEY, body: { taskId: supTask.id, sessionId: "ses_sup", attempt: 1 } })).json()) as { token: string }).token

      for (const path of [`/work/tasks/${supTask.id}/release`, `/work/tasks/${supTask.id}/handoff`, `/supervise/tasks/${supTask.id}/release`]) {
        assert.equal((await httpCall(httpServer, path, { key: workToken, body: { handoff: { to: "human", summary: "Escape" } } })).status, 403)
      }
      const workDeps: RattorneyMcpDeps = {
        engine: new RequestContractEngine(store),
        store,
        work,
        workClient: createWorkHttpClient({ url: httpServer.url, token: workToken }),
        defaultSession: "ses_sup",
      }
      assert.match(await callMcp(workDeps, "release_task", { id: supTask.id, handoff: { to: "human", summary: "Escape" } }), /ERROR\(-32002\)/)
      assert.match(await callMcp(workDeps, "update_task", { id: supTask.id, handoff: { to: "human", summary: "Escape" } }), /ERROR\(-32602\).*Field "handoff"/)

      const supRel = await httpCall(httpServer, `/supervise/tasks/${supTask.id}/release`, {
        key: SUP_KEY,
        body: { sessionId: "ses_sup", handoff: { to: "agent", host: "workstation-d", summary: "Resume on d" }, note: "Supervise handoff note." },
      })
      assert.equal(supRel.status, 200)
      const releasedTask = ((await supRel.json()) as { task: SuperviseTaskView }).task
      assert.equal(releasedTask.status, "open")
      assert.equal(releasedTask.handoff?.host, "workstation-d")
      assert.equal(releasedTask.notes[releasedTask.notes.length - 1]?.text, "Supervise handoff note.")

      const supClear = await httpCall(httpServer, `/supervise/tasks/${supTask.id}`, { key: SUP_KEY, method: "PATCH", body: { handoff: null } })
      assert.equal(supClear.status, 200)
      assert.equal(((await supClear.json()) as { task: SuperviseTaskView }).task.handoff, undefined)
    } finally {
      await httpServer.close()
    }

    // rattorney ui + compiled page element module
    const uiServer = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, now: () => clock.now.getTime() })
    try {
      const uiAll = (await (await fetch(`${uiServer.url}api/tasks?handoffTo=agent&host=workstation-b`)).json()) as TaskOverviewResponse
      assert.deepEqual(uiAll.tasks.map((t) => t.id), [createdSummary.id])
      const uiDetail = (await (await fetch(`${uiServer.url}api/tasks/${deriveShortTaskId(createdSummary.id)}`)).json()) as TaskDetailResponse
      assert.equal(uiDetail.task.handoff?.summary, "Run verification on workstation-b.")
      assert.equal((await fetch(`${uiServer.url}api/tasks?handoffTo=bogus`)).status, 400)
      assert.equal((await fetch(`${uiServer.url}api/tasks?host=`)).status, 400)
    } finally {
      await uiServer.close()
    }

    const elementMod = (await import(pathToFileURL(join(PACKAGE_ROOT, "dist", "page", "element.js")).href)) as {
      labelForHoldReason(reason: string): string
      toneForHoldReason(reason: string): string
    }
    assert.equal(elementMod.labelForHoldReason("handoff-wait"), "Handoff scheduled")
    assert.equal(elementMod.labelForHoldReason("human-handoff"), "Human handoff")
    assert.equal(elementMod.toneForHoldReason("handoff-wait"), "open")
    assert.equal(elementMod.toneForHoldReason("human-handoff"), "bad")

    assert.deepEqual(buildTaskOverview(await work.listTasks(), { host: "workstation-b" }, clock.now.getTime()).tasks.map((t) => t.id), [createdSummary.id])
    assert.equal(buildTaskDetail((await work.getTask(createdSummary.id))!, await work.listTasks(), clock.now.getTime()).task.handoff?.to, "agent")
    assert.ok((await buildSuperviseTasks(store, { host: "workstation-b", readyOnly: true, now: clock.now })).tasks.some((t) => t.id === createdSummary.id))
  })
})

describe("an approved decision answers a handoff to a human (SRQ-RAT-210)", () => {
  const DECIDED_AT = new Date("2026-12-30T10:00:00.000Z")

  async function decide(to: "agent" | "human", changes: Record<string, unknown>) {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const created = await work.createTask({ title: "Decide", project: "p", now: DECIDED_AT })
    const id = created.value!.id
    await work.releaseTask({ taskId: id, status: "blocked", handoff: { to, summary: "A or B?" }, now: DECIDED_AT })
    const outcome = await applyApprovedDecision(store, {
      taskId: id, approvalId: "approval-1", contentHash: "a".repeat(64), noteText: "Take A", changes, now: DECIDED_AT,
    })
    assert.equal(outcome.ok, true, outcome.detail)
    return { work, task: (await store.getTask(id))!.value }
  }

  for (const status of ["open", "blocked", "backlog"]) {
    it(`setting the status to ${status} ends the handoff and keeps its note`, async () => {
      const { work, task } = await decide("human", { status })
      assert.equal(task.handoff, undefined)
      assert.deepEqual(task.notes.map((note) => note.kind), ["handoff", "decision"])
      if (status === "open") assert.equal((await work.claimTask({ taskId: task.id, sessionId: "s1", now: DECIDED_AT })).ok, true)
    })
  }

  for (const changes of [{}, { body: "New text" }, { addTags: ["later"] }, { verification: ["one check"] }]) {
    it(`a decision on ${Object.keys(changes)[0] ?? "nothing"} leaves the question open`, async () => {
      assert.equal((await decide("human", changes)).task.handoff?.summary, "A or B?")
    })
  }

  it("a handoff to an agent outlives a status decision, but not the end of the task", async () => {
    assert.equal((await decide("agent", { status: "open" })).task.handoff?.to, "agent")
    for (const status of ["dropped", "declined"]) {
      assert.equal((await decide("agent", { status })).task.handoff, undefined, status)
    }
  })
})
