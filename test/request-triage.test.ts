import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import type { LocalLiveSessionsSnapshot } from "@cmoniq/cmoniq-ide-adapter"
import {
  buildOpenRequestTriageViews,
  deriveShortTaskId,
  evaluateOpenRequestTriageMap,
  handleRattorneyMcpRequest,
  MemoryStore,
  RECORD_SCHEMA_VERSION,
  REQUEST_ACCEPTED,
  REQUEST_OPEN,
  REQUEST_STALE_IDLE_MS,
  RequestContractEngine,
  STATE_VALIDATED,
  STATE_WORKING,
  WorkEngine,
  type JsonRpcResponse,
  type MessageRecord,
  type OpenRequestTriageView,
  type RattorneyMcpDeps,
  type Task,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

/**
 * Opt-in read-only triage projection for open requests (`SRQ-RAT-218`).
 *
 * Proves TST-RAT-218 — default open-request listings stay unchanged while CLI `--triage`
 * and MCP `list_open_requests({ triage: true })` attach deterministic read-only staleness
 * signals across linked tasks, worktrees, live processes, session activity, and same-session
 * continuations with fail-open probe resilience.
 */

const NOW_ISO = "2026-12-30T12:00:00.000Z"
const NOW_MS = Date.parse(NOW_ISO)

function makeMessage(
  overrides: Partial<MessageRecord> & { id: string; session: string; stamp: string },
): MessageRecord {
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    received: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:05:00.000Z",
    state: STATE_WORKING,
    prompt: "Run task",
    requests: [],
    ...overrides,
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
    createdAt: "2026-12-28T08:00:00.000Z",
    updatedAt: "2026-12-29T08:00:00.000Z",
    ...overrides,
  }
}

function makeLiveSnapshot(
  overrides: Partial<LocalLiveSessionsSnapshot> = {},
): LocalLiveSessionsSnapshot {
  return {
    inspectedAt: NOW_ISO,
    wmctrlAvailable: true,
    availability: {
      opencode: { binaryAvailable: true, daemonReachable: true },
      "claude-code": { binaryAvailable: true },
      antigravity: { binaryAvailable: true },
      codex: { binaryAvailable: true },
    },
    sessions: [],
    bySessionId: {},
    ...overrides,
  }
}

function makeMcpDeps(store: MemoryStore, defaultSession: string): RattorneyMcpDeps {
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession,
    warn: () => {},
  }
}

function toolPayload(res: JsonRpcResponse | null): Record<string, unknown> {
  assert.ok(res, "MCP handler answered")
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const text = result.content?.[0]?.text ?? ""
  return parseMarkedJson(text) as Record<string, unknown>
}

describe("SRQ-RAT-218 open request triage projection", () => {
  it("preserves compact default open-request output across engine, CLI, and MCP without mutating records", async () => {
    const store = new MemoryStore()
    await store.init()
    const engine = new RequestContractEngine(store)
    const msg = makeMessage({
      id: "msg:2026-12-28T10-00-00-000Z:ses-compact",
      session: "ses-compact",
      stamp: "2026-12-28T10-00-00-000Z",
      ide: "opencode",
      branch: "session/ses-compact",
      received: "2026-12-28T10:00:00.000Z",
      updatedAt: "2026-12-28T10:05:00.000Z",
      requests: [
        {
          id: "2026-12-28T10-00-00-000Z_r1",
          state: REQUEST_OPEN,
          reading: { title: "Compact request" },
        },
      ],
    })
    await store.putMessage(msg)
    const beforeRecord = structuredClone((await store.getMessage(msg.id))?.value)

    // Default engine view omits triage
    const plainEngine = await engine.viewOpen("ses-compact")
    assert.equal(plainEngine.length, 1)
    assert.equal("triage" in plainEngine[0]!, false)

    // Default CLI omits triage
    const cliPlain = await runCliCapture(["request", "open", "--session", "ses-compact"], store)
    assert.equal(cliPlain.code, 0, cliPlain.err)
    const cliPlainData = JSON.parse(cliPlain.out) as { open: Array<Record<string, unknown>> }
    assert.equal(cliPlainData.open.length, 1)
    assert.equal("triage" in cliPlainData.open[0]!, false)

    // CLI --triage attaches read-only triage
    const cliTriage = await runCliCapture(["request", "open", "--session", "ses-compact", "--triage"], store)
    assert.equal(cliTriage.code, 0, cliTriage.err)
    const cliTriageData = JSON.parse(cliTriage.out) as { open: OpenRequestTriageView[] }
    assert.equal(cliTriageData.open.length, 1)
    assert.equal(cliTriageData.open[0]?.triage.ide, "opencode")
    assert.equal(cliTriageData.open[0]?.triage.branch, "session/ses-compact")
    assert.ok(Array.isArray(cliTriageData.open[0]?.triage.staleSignals))

    // Default MCP list_open_requests omits triage
    const deps = makeMcpDeps(store, "ses-compact")
    const mcpPlain = toolPayload(
      await handleRattorneyMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_open_requests", arguments: { session: "ses-compact" } } },
        deps,
      ),
    ) as { open: Array<Record<string, unknown>> }
    assert.equal(mcpPlain.open.length, 1)
    assert.equal("triage" in mcpPlain.open[0]!, false)

    // MCP list_open_requests({ triage: true }) attaches read-only triage
    const mcpTriage = toolPayload(
      await handleRattorneyMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_open_requests", arguments: { session: "ses-compact", triage: true } },
        },
        deps,
      ),
    ) as { open: OpenRequestTriageView[] }
    assert.equal(mcpTriage.open.length, 1)
    assert.equal(mcpTriage.open[0]?.triage.ide, "opencode")
    assert.equal(typeof mcpTriage.open[0]?.triage.idleMs, "number")

    // Stored record is strictly unchanged
    const afterRecord = (await store.getMessage(msg.id))?.value
    assert.deepEqual(afterRecord, beforeRecord)
  })

  it("correlates closed, reclaimed, and handed-off linked tasks (full and short IDs), active vs expired leases, and same-session continuations", async () => {
    const store = new MemoryStore()
    await store.init()

    const closedTask = makeTask({
      id: "task:2026-12-27T10-00-00-000Z-closed-work",
      title: "Already completed task",
      status: "resolved",
      resolution: "completed",
      closedAt: "2026-12-29T18:00:00.000Z",
    })
    const reclaimedTask = makeTask({
      id: "task:2026-12-27T11-00-00-000Z-reclaimed-work",
      title: "Claimed by sibling",
      status: "ongoing",
      claim: {
        sessionId: "ses-sibling",
        claimedAt: "2026-12-30T11:30:00.000Z",
        leaseExpiresAt: "2026-12-30T12:30:00.000Z",
        attempt: 1,
      },
    })
    const expiredClaimTask = makeTask({
      id: "task:2026-12-27T11-30-00-000Z-expired-claim",
      title: "Expired foreign claim",
      status: "ongoing",
      claim: {
        sessionId: "ses-sibling",
        claimedAt: "2026-12-30T08:00:00.000Z",
        leaseExpiresAt: "2026-12-30T09:00:00.000Z",
        attempt: 1,
      },
    })
    const handedOffTask = makeTask({
      id: "task:2026-12-27T12-00-00-000Z-handed-off",
      title: "Handed off after turn",
      status: "open",
      handoff: {
        to: "human",
        summary: "Review migration",
        at: "2026-12-30T11:00:00.000Z",
        fromSession: "ses-handoff",
      },
    })
    await Promise.all([
      store.putTask(closedTask),
      store.putTask(reclaimedTask),
      store.putTask(expiredClaimTask),
      store.putTask(handedOffTask),
    ])

    // Short task ID resolves closedTask
    const closedShortId = deriveShortTaskId(closedTask.id)
    const msgClosed = makeMessage({
      id: "msg:2026-12-29T10-00-00-000Z:ses-closed-task",
      session: "ses-closed-task",
      stamp: "2026-12-29T10-00-00-000Z",
      ide: "opencode",
      received: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:00.000Z",
      requests: [
        {
          id: "req-closed-task",
          state: REQUEST_OPEN,
          reading: { title: "Work on closed task", taskId: closedShortId, incidentId: "inc:demo" },
          validation: { verdict: "judgement-needed", evidence: "Waiting review" },
        },
      ],
    })
    const msgReclaimed = makeMessage({
      id: "msg:2026-12-30T11-00-00-000Z:ses-reclaimed",
      session: "ses-reclaimed",
      stamp: "2026-12-30T11-00-00-000Z",
      ide: "claude-code",
      received: "2026-12-30T11:00:00.000Z",
      updatedAt: "2026-12-30T11:10:00.000Z",
      requests: [
        {
          id: "req-reclaimed",
          state: REQUEST_OPEN,
          reading: { title: "Reclaimed task request", taskId: reclaimedTask.id },
        },
        {
          id: "req-expired-claim",
          state: REQUEST_OPEN,
          reading: { title: "Expired foreign claim request", taskId: expiredClaimTask.id },
        },
      ],
    })
    const msgHandoff = makeMessage({
      id: "msg:2026-12-30T10-00-00-000Z:ses-handoff",
      session: "ses-handoff",
      stamp: "2026-12-30T10-00-00-000Z",
      ide: "antigravity",
      received: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:15:00.000Z",
      requests: [
        {
          id: "req-handoff",
          state: REQUEST_OPEN,
          reading: { title: "Handed off task request", taskId: handedOffTask.id },
        },
      ],
    })
    // Same-session continuation: settled vs open
    const msgContParent = makeMessage({
      id: "msg:2026-12-30T09-00-00-000Z:ses-cont",
      session: "ses-cont",
      stamp: "2026-12-30T09-00-00-000Z",
      ide: "codex",
      received: "2026-12-30T09:00:00.000Z",
      updatedAt: "2026-12-30T09:10:00.000Z",
      requests: [
        { id: "req-cont-settled-parent", state: REQUEST_OPEN, reading: { title: "Parent continued & accepted" } },
        { id: "req-cont-open-parent", state: REQUEST_OPEN, reading: { title: "Parent continued still open" } },
      ],
    })
    const msgContChild = makeMessage({
      id: "msg:2026-12-30T11-00-00-000Z:ses-cont",
      session: "ses-cont",
      stamp: "2026-12-30T11-00-00-000Z",
      ide: "codex",
      received: "2026-12-30T11:00:00.000Z",
      updatedAt: "2026-12-30T11:05:00.000Z",
      state: STATE_VALIDATED,
      requests: [
        {
          id: "req-cont-settled-child",
          state: REQUEST_ACCEPTED,
          continues: "req-cont-settled-parent",
          reading: { title: "Accepted successor" },
          validation: { verdict: "completed", evidence: "Done" },
          decision: { kind: "accepted", at: "2026-12-30T11:04:00.000Z" },
        },
        {
          id: "req-cont-open-child",
          state: REQUEST_OPEN,
          continues: "req-cont-open-parent",
          reading: { title: "Open successor" },
        },
      ],
    })

    await Promise.all([
      store.putMessage(msgClosed),
      store.putMessage(msgReclaimed),
      store.putMessage(msgHandoff),
      store.putMessage(msgContParent),
      store.putMessage(msgContChild),
    ])

    const liveSnapshot = makeLiveSnapshot({
      bySessionId: {
        "ses-reclaimed": {
          ide: "claude-code",
          sessionId: "ses-reclaimed",
          running: true,
          status: "busy",
          canFocus: false,
          canMessage: false,
        },
        "ses-handoff": {
          ide: "antigravity",
          sessionId: "ses-handoff",
          running: true,
          status: "idle",
          canFocus: true,
          canMessage: false,
        },
      },
    })

    const views = await buildOpenRequestTriageViews(store, undefined, {
      now: () => NOW_MS,
      readSessionIdleMs: (sid) => (sid === "ses-closed-task" ? REQUEST_STALE_IDLE_MS + 60_000 : 10 * 60_000),
      inspectLiveSessions: async () => liveSnapshot,
      inspectWorktree: (rec) =>
        rec.session === "ses-closed-task"
          ? { state: "missing", path: "/tmp/demo/.worktrees/ses-closed-task" }
          : rec.session === "ses-reclaimed"
            ? { state: "present-dirty", path: "/tmp/demo/.worktrees/ses-reclaimed" }
            : rec.session === "ses-handoff"
              ? { state: "landed", path: "/tmp/demo/.worktrees/ses-handoff", commitsAhead: 0 }
              : { state: "present-clean", path: "/tmp/demo/.worktrees/ses-cont" },
    })

    const byId = new Map(views.map((v) => [v.id, v]))

    const closedView = byId.get("req-closed-task")!
    assert.equal(closedView.triage.incidentId, "inc:demo")
    assert.equal(closedView.triage.validationVerdict, "judgement needed")
    assert.equal(closedView.triage.linkedTask?.id, closedTask.id)
    assert.equal(closedView.triage.linkedTask?.shortId, closedShortId)
    assert.equal(closedView.triage.linkedTask?.status, "resolved")
    assert.equal(closedView.triage.linkedTask?.effectiveStatus, "closed")
    assert.equal(closedView.triage.linkedTask?.resolution, "completed")
    assert.equal(closedView.triage.linkedTask?.closedAt, "2026-12-29T18:00:00.000Z")
    assert.equal(closedView.triage.processState, "not-running")
    assert.equal(closedView.triage.worktree.state, "missing")
    assert.ok(closedView.triage.idleMs >= REQUEST_STALE_IDLE_MS)
    assert.deepEqual(closedView.triage.staleSignals, [
      "linked-task-closed",
      "worktree-missing",
      "process-not-running",
      "idle-over-24h",
    ])

    const reclaimedView = byId.get("req-reclaimed")!
    assert.equal(reclaimedView.triage.processState, "running-busy")
    assert.equal(reclaimedView.triage.worktree.state, "present-dirty")
    assert.equal(reclaimedView.triage.linkedTask?.claimedByOtherSession, true)
    assert.deepEqual(reclaimedView.triage.staleSignals, ["linked-task-reclaimed"])

    const expiredClaimView = byId.get("req-expired-claim")!
    assert.equal(expiredClaimView.triage.linkedTask?.claimedByOtherSession, false)
    assert.deepEqual(expiredClaimView.triage.staleSignals, [])

    const handoffView = byId.get("req-handoff")!
    assert.equal(handoffView.triage.processState, "running-idle")
    assert.equal(handoffView.triage.worktree.state, "landed")
    assert.equal(handoffView.triage.linkedTask?.handoffTo, "human")
    assert.deepEqual(handoffView.triage.staleSignals, ["linked-task-handed-off"])

    const contSettledView = byId.get("req-cont-settled-parent")!
    assert.equal(contSettledView.triage.continuedBy.length, 1)
    assert.equal(contSettledView.triage.continuedBy[0]?.id, "req-cont-settled-child")
    assert.ok(contSettledView.triage.staleSignals.includes("continued-in-session"))

    const contOpenView = byId.get("req-cont-open-parent")!
    assert.equal(contOpenView.triage.continuedBy.length, 1)
    assert.equal(contOpenView.triage.staleSignals.includes("continued-in-session"), false)
  })

  it("inspects real git worktrees (clean, dirty, missing) and fails open when probes fail or IDE discovery is unavailable", async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "rat-req-triage-wt-"))
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

    execFileSync("git", ["init", "-b", "main"], { cwd: tmpRoot, stdio: "ignore" })
    execFileSync("git", ["config", "user.email", "test@localhost"], { cwd: tmpRoot, stdio: "ignore" })
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRoot, stdio: "ignore" })
    writeFileSync(join(tmpRoot, "README.md"), "hello\n", "utf8")
    execFileSync("git", ["add", "README.md"], { cwd: tmpRoot, stdio: "ignore" })
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRoot, stdio: "ignore" })

    const cleanWt = join(tmpRoot, ".worktrees", "ses-wt-clean")
    const dirtyWt = join(tmpRoot, ".worktrees", "ses-wt-dirty")
    const missingWt = join(tmpRoot, ".worktrees", "ses-wt-missing")
    execFileSync("git", ["worktree", "add", "-b", "session/ses-wt-clean", cleanWt, "main"], {
      cwd: tmpRoot,
      stdio: "ignore",
    })
    execFileSync("git", ["worktree", "add", "-b", "session/ses-wt-dirty", dirtyWt, "main"], {
      cwd: tmpRoot,
      stdio: "ignore",
    })
    writeFileSync(join(dirtyWt, "dirty.txt"), "uncommitted\n", "utf8")

    const records: MessageRecord[] = [
      makeMessage({
        id: "msg:2026-12-30T11-00-00-000Z:ses-wt-clean",
        session: "ses-wt-clean",
        stamp: "2026-12-30T11-00-00-000Z",
        ide: "opencode",
        repo: cleanWt,
        branch: "session/ses-wt-clean",
        requests: [{ id: "r-clean", state: REQUEST_OPEN, reading: { title: "Clean wt" } }],
      }),
      makeMessage({
        id: "msg:2026-12-30T11-00-00-000Z:ses-wt-dirty",
        session: "ses-wt-dirty",
        stamp: "2026-12-30T11-00-00-000Z",
        ide: "opencode",
        repo: dirtyWt,
        branch: "session/ses-wt-dirty",
        requests: [{ id: "r-dirty", state: REQUEST_OPEN, reading: { title: "Dirty wt" } }],
      }),
      makeMessage({
        id: "msg:2026-12-30T11-00-00-000Z:ses-wt-missing",
        session: "ses-wt-missing",
        stamp: "2026-12-30T11-00-00-000Z",
        ide: "opencode",
        repo: missingWt,
        branch: "session/ses-wt-missing",
        requests: [{ id: "r-missing", state: REQUEST_OPEN, reading: { title: "Missing wt" } }],
      }),
    ]

    // When opencode daemon is unreachable, processState degrades to unknown instead of false not-running
    const unavailableSnapshot = makeLiveSnapshot({
      availability: {
        opencode: { binaryAvailable: true, daemonReachable: false },
        "claude-code": { binaryAvailable: false },
        antigravity: { binaryAvailable: false },
        codex: { binaryAvailable: false },
      },
    })

    const map = await evaluateOpenRequestTriageMap({
      openRecords: records,
      sessionHistories: new Map(records.map((r) => [r.session, [r]])),
      deps: {
        now: () => NOW_MS,
        readSessionIdleMs: () => 5 * 60_000,
        inspectLiveSessions: async () => unavailableSnapshot,
      },
    })

    assert.equal(map.get("r-clean")?.worktree.state, "present-clean")
    assert.equal(map.get("r-clean")?.processState, "unknown")
    assert.equal(map.get("r-dirty")?.worktree.state, "present-dirty")
    assert.equal(map.get("r-missing")?.worktree.state, "missing")
    assert.ok(map.get("r-missing")?.staleSignals.includes("worktree-missing"))

    // Every probe throwing still returns triage entries with unknown states
    const failOpen = await evaluateOpenRequestTriageMap({
      openRecords: [records[0]!],
      sessionHistories: new Map([[records[0]!.session, [records[0]!]]]),
      deps: {
        now: () => NOW_MS,
        readSessionIdleMs: () => {
          throw new Error("activity dir unavailable")
        },
        inspectLiveSessions: async () => {
          throw new Error("ide probe failed")
        },
        inspectWorktree: () => {
          throw new Error("git failed")
        },
        loadTasksById: async () => {
          throw new Error("store failed")
        },
      },
    })
    assert.equal(failOpen.get("r-clean")?.processState, "unknown")
    assert.equal(failOpen.get("r-clean")?.worktree.state, "unknown")
    assert.deepEqual(failOpen.get("r-clean")?.staleSignals, [])
  })
})
