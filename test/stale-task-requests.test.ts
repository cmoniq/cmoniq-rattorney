import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import type { LocalLiveSessionCapability, LocalLiveSessionsSnapshot } from "@cmoniq/cmoniq-ide-adapter"
import { handleSuperviseWriteRoute } from "../src/adapters/supervise-write-routes.js"
import { runWorktreeCleanCommand } from "../src/cli/worktree-clean-command.js"
import { formatPassiveExpiryNotice } from "../src/core/no-reply-expiry.js"
import {
  deriveShortTaskId,
  findOpenRequestsForRemovedWorktrees,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  TASK_TRANSITION_TRIGGER,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { buildLiveRequestsOverview } from "../src/ui/requests-model.js"
import { recordWorktreeSession } from "../src/worktree/worktree-session.js"
import type { IncomingMessage } from "node:http"
import { Readable } from "node:stream"

let tick = Date.parse("2026-12-31T14:00:00.000Z")
function nextDate(): Date {
  tick += 1000
  return new Date(tick)
}

function makeSnapshot(
  entries: Record<string, { ide: "opencode" | "claude-code" | "antigravity" | "codex"; running: boolean; status?: "busy" | "idle" }>,
  availabilityOverride?: Partial<LocalLiveSessionsSnapshot["availability"]>,
): LocalLiveSessionsSnapshot {
  const bySessionId: Record<string, LocalLiveSessionCapability> = {}
  for (const [sessionId, info] of Object.entries(entries)) {
    bySessionId[sessionId] = {
      sessionId,
      ide: info.ide,
      running: info.running,
      ...(info.running ? { status: info.status ?? "idle" } : {}),
      canFocus: false,
      canMessage: false,
    }
  }
  return {
    inspectedAt: new Date(tick).toISOString(),
    wmctrlAvailable: true,
    availability: {
      opencode: { binaryAvailable: true, daemonReachable: true },
      "claude-code": { binaryAvailable: true },
      antigravity: { binaryAvailable: true },
      codex: { binaryAvailable: true },
      ...availabilityOverride,
    },
    bySessionId,
    sessions: Object.values(bySessionId),
  }
}

async function callMcp(
  deps: RattorneyMcpDeps,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; json?: Record<string, unknown> }> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } },
    deps,
  )) as JsonRpcResponse
  assert.ok(res)
  const result = res.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
  const text = (result?.content ?? []).map((c) => c.text ?? "").join("\n")
  let json: Record<string, unknown> | undefined
  try {
    json = JSON.parse(result?.content?.[0]?.text ?? "") as Record<string, unknown>
  } catch {
    json = undefined
  }
  return { isError: result?.isError === true, text, json }
}

describe("SRQ-RAT-232: stale task-linked request handling on task close, release, and handoff", () => {
  it("concludes confirmed not-running sessions' stale task-linked requests on task close (full id, short id, requestIds), drops open questions, preserves SRQ-RAT-226 holds, updates UI Live view, and surfaces one-time passive resume notice (SRQ-RAT-209)", async () => {
    const store = new MemoryStore()
    const deadSessionA = "fe9fb622-dead-session"
    const deadSessionB = "8c6a0a26-dead-session"
    const rescueSession = "rescue-session-1"

    const snapshot = makeSnapshot({
      [deadSessionA]: { ide: "antigravity", running: false },
      [deadSessionB]: { ide: "claude-code", running: false },
    })
    const work = new WorkEngine(store, undefined, {
      staleTaskRequestDeps: { inspectLiveSessions: async () => snapshot },
    })
    const engine = new RequestContractEngine(store, work)

    const task = (await work.createTask({ project: "rattorney", title: "Rescue stale task" })).value!
    const shortId = deriveShortTaskId(task.id)

    // Dead session A opened a request with short task ID, a blocking question, and an open SRQ-RAT-226 hold.
    await engine.recordPrompt({ session: deadSessionA, prompt: `Work on ${shortId}`, origin: "user", ide: "antigravity", when: nextDate() })
    const readA = await engine.recordReading({
      session: deadSessionA,
      requests: [{
        title: "Dead A work",
        "requested-action": "Fix pipeline",
        "expected-result": "Pipeline green",
        taskId: shortId,
        holds: ["confirm deployment window"],
      }],
    })
    assert.equal(readA.ok, true)
    const reqA = readA.raisedIds![0]!
    await engine.recordQuestion({
      session: deadSessionA,
      requestId: reqA,
      questions: ["Should we deploy tonight?"],
    })

    // Dead session B opened a request linked only via task.requestIds (and validated judgement-needed).
    await engine.recordPrompt({ session: deadSessionB, prompt: "Check same task", origin: "user", ide: "claude-code", when: nextDate() })
    const readB = await engine.recordReading({
      session: deadSessionB,
      requests: [{ title: "Dead B review", "requested-action": "Review fix", "expected-result": "Reviewed", taskId: null }],
    })
    assert.equal(readB.ok, true)
    const reqB = readB.raisedIds![0]!
    await engine.recordValidation({
      session: deadSessionB,
      requestId: reqB,
      verdict: "judgement-needed",
      evidence: "Awaiting decision",
    })
    const storedTask = await store.getTask(task.id)
    assert.ok(storedTask)
    await store.putTask({ ...storedTask.value, requestIds: [reqB] })

    // Before close, both dead sessions' requests appear in UI Live view.
    const liveBefore = buildLiveRequestsOverview(await store.listAllMessages({ openOnly: true }))
    assert.equal(liveBefore.requests.some((r) => r.id === reqA), true)
    assert.equal(liveBefore.requests.some((r) => r.id === reqB), true)

    // Rescue session closes task via MCP close_task.
    const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: rescueSession, env: { RATTORNEY_CONTRACT_PUBLISH: "off" }, warn: () => {} }
    const closeRes = await callMcp(mcpDeps, "close_task", { id: task.id, resolution: "completed", session: rescueSession })
    assert.equal(closeRes.isError, false)
    assert.equal((await work.getTask(task.id))?.status, "resolved")

    const concluded = closeRes.json?.concludedStaleRequests as Array<{ requestId: string; session: string; trigger: string; reason: string }> | undefined
    assert.ok(concluded && concluded.length === 2, "both confirmed not-running stale requests are concluded")
    assert.deepEqual(concluded.map((c) => c.requestId).sort(), [reqA, reqB].sort())
    assert.ok(concluded.every((c) => c.trigger === TASK_TRANSITION_TRIGGER))
    assert.ok(concluded.every((c) => c.reason.includes(shortId) && c.reason.includes("closed (completed)")))
    assert.equal(closeRes.json?.openLinkedRequests, undefined)

    // Verify dead session A's request is superseded, blocking question dropped, and SRQ-RAT-226 hold preserved.
    const viewA = await engine.viewSession(deadSessionA)
    const entryA = viewA[0]!.requests[0]!
    assert.equal(entryA.state, "superseded")
    assert.equal(entryA.decision?.trigger, TASK_TRANSITION_TRIGGER)
    assert.equal(entryA.questions?.[0]?.resolution, "dropped")
    assert.equal(entryA.holds?.[0]?.state, "open", "SRQ-RAT-226 hold must never be implicitly lifted")

    // Verify UI Live view immediately excludes both concluded requests.
    const liveAfter = buildLiveRequestsOverview(await store.listAllMessages({ openOnly: true }))
    assert.equal(liveAfter.requests.some((r) => r.id === reqA), false)
    assert.equal(liveAfter.requests.some((r) => r.id === reqB), false)

    // If deadSessionA ever resumes with a new user prompt, it receives a one-time passive notice
    // and `*Settled from earlier:*` via SRQ-RAT-209.
    const noticed = await engine.consumeNoReplyNotices(deadSessionA)
    assert.equal(noticed.length, 1)
    assert.equal(noticed[0]!.trigger, TASK_TRANSITION_TRIGGER)
    const noticeText = formatPassiveExpiryNotice(noticed)
    assert.match(noticeText ?? "", /linked task changed while this session was not running/)
    assert.match(noticeText ?? "", new RegExp(shortId))

    // Second consume is a no-op (one-time notice).
    const noticedAgain = await engine.consumeNoReplyNotices(deadSessionA)
    assert.equal(noticedAgain.length, 0)

    // Returning prompt's reply contents renders `*Settled from earlier:*` with `linked task updated`.
    await engine.recordPrompt({ session: deadSessionA, prompt: "Status check", origin: "user", ide: "antigravity", when: nextDate() })
    const resumeMcp: RattorneyMcpDeps = { engine, store, work, defaultSession: deadSessionA, env: { RATTORNEY_CONTRACT_PUBLISH: "off" }, warn: () => {} }
    const chatRes = await callMcp(resumeMcp, "read_request", { session: deadSessionA, chat: "no task - read-only" })
    assert.equal(chatRes.isError, false)
    assert.match(chatRes.text, /\*Settled from earlier:\*.*Dead A work.*superseded, linked task updated/)
  })

  it("handles stale request on task handoff/release without ever closing the open task (t-e8928f / 91375f79 replay) and works over /supervise routes", async () => {
    const store = new MemoryStore()
    const deadSession = "91375f79-dead-worker"
    const rescueSession = "rescue-handoff-session"

    const snapshot = makeSnapshot({
      [deadSession]: { ide: "codex", running: false },
    })
    const work = new WorkEngine(store, undefined, {
      staleTaskRequestDeps: { inspectLiveSessions: async () => snapshot },
    })
    const engine = new RequestContractEngine(store, work)

    const task = (await work.createTask({ project: "rattorney", title: "Open task t-e8928f replay" })).value!
    const shortId = deriveShortTaskId(task.id)
    const claimTime = nextDate()
    assert.equal((await work.claimTask({ taskId: task.id, sessionId: deadSession, leaseMs: 60_000, now: claimTime })).ok, true)

    await engine.recordPrompt({ session: deadSession, prompt: `Work on ${shortId}`, origin: "user", ide: "codex", when: nextDate() })
    const deadRead = await engine.recordReading({
      session: deadSession,
      requests: [{ title: "Dead worker turn", "requested-action": "Implement", "expected-result": "Done", taskId: shortId }],
    })
    assert.equal(deadRead.ok, true)
    const deadReqId = deadRead.raisedIds![0]!

    // Rescue session opens its own request and hands off the task after deadSession's lease expired.
    await engine.recordPrompt({ session: rescueSession, prompt: `Hand off ${shortId}`, origin: "user", ide: "antigravity", when: nextDate() })
    await engine.recordReading({
      session: rescueSession,
      requests: [{ title: "Triage handoff", "requested-action": "Hand off task", "expected-result": "Handoff recorded", taskId: shortId }],
    })

    const afterLeaseExpiry = new Date(claimTime.getTime() + 120_000)
    const handoffRes = await work.handoffTask({
      taskId: task.id,
      sessionId: rescueSession,
      handoff: { to: "agent", summary: "Dead worker stopped; ready for fresh session." },
      now: afterLeaseExpiry,
    })
    assert.equal(handoffRes.ok, true)
    assert.equal(handoffRes.value?.status, "open", "concluding a stale request on handoff must NEVER close an open task")
    assert.equal(handoffRes.value?.handoff?.to, "agent")
    assert.equal(handoffRes.concludedStaleRequests?.length, 1)
    assert.equal(handoffRes.concludedStaleRequests?.[0]?.requestId, deadReqId)
    assert.match(handoffRes.concludedStaleRequests?.[0]?.reason ?? "", /handed off/)

    // Dead session's request is superseded; rescue session's own active request stays untouched!
    assert.equal((await engine.viewOpen(deadSession)).length, 0)
    assert.equal((await engine.viewOpen(rescueSession)).length, 1)

    // Verify /supervise/tasks/:id/close surfaces concludedStaleRequests in HTTP response too.
    const dead2 = "36191182-dead-session"
    const snap2 = makeSnapshot({ [dead2]: { ide: "opencode", running: false } })
    const work2 = new WorkEngine(store, undefined, {
      staleTaskRequestDeps: { inspectLiveSessions: async () => snap2 },
    })
    const task2 = (await work2.createTask({ project: "rattorney", title: "Supervise close replay" })).value!
    await engine.recordPrompt({ session: dead2, prompt: "Run task 2", origin: "user", ide: "opencode", when: nextDate() })
    const r2 = await engine.recordReading({
      session: dead2,
      requests: [{ title: "Dead 2 work", "requested-action": "Do task 2", "expected-result": "Done", taskId: task2.id }],
    })
    const req2 = r2.raisedIds![0]!

    const fakeReq = Readable.from([JSON.stringify({ resolution: "dropped", sessionId: "supervisor" })]) as unknown as IncomingMessage
    fakeReq.method = "POST"
    let status = 0
    let payload: Record<string, unknown> = {}
    const handled = await handleSuperviseWriteRoute(
      fakeReq,
      `/supervise/tasks/${encodeURIComponent(task2.id)}/close`,
      "supervise",
      store,
      work2,
      () => nextDate(),
      (code, body) => {
        status = code
        payload = body as Record<string, unknown>
      },
    )
    assert.equal(handled, true)
    assert.equal(status, 200)
    const supConcluded = payload.concludedStaleRequests as Array<{ requestId: string }> | undefined
    assert.equal(supConcluded?.length, 1)
    assert.equal(supConcluded?.[0]?.requestId, req2)
  })

  it("leaves open requests of genuinely live sessions (running-busy, running-idle) and unprobed/unknown sessions completely untouched and surfaces them in openLinkedRequests", async () => {
    const store = new MemoryStore()
    const liveBusySession = "live-busy-sibling"
    const liveIdleSession = "live-idle-sibling"
    const unknownSession = "remote-unprobed-session"
    const deadSession = "dead-local-session"
    const callerSession = "caller-session"

    const snapshot = makeSnapshot(
      {
        [liveBusySession]: { ide: "opencode", running: true, status: "busy" },
        [liveIdleSession]: { ide: "antigravity", running: true, status: "idle" },
        [deadSession]: { ide: "claude-code", running: false },
      },
      // Codex binary unavailable -> unknownSession resolves to "unknown" (fail-closed!).
      { codex: { binaryAvailable: false } },
    )
    const work = new WorkEngine(store, undefined, {
      staleTaskRequestDeps: { inspectLiveSessions: async () => snapshot },
    })
    const engine = new RequestContractEngine(store, work)

    const task = (await work.createTask({ project: "rattorney", title: "Shared task isolation" })).value!
    const shortId = deriveShortTaskId(task.id)

    for (const [sid, ide] of [
      [liveBusySession, "opencode"],
      [liveIdleSession, "antigravity"],
      [unknownSession, "codex"],
      [deadSession, "claude-code"],
    ] as const) {
      await engine.recordPrompt({ session: sid, prompt: `Inspect ${shortId}`, origin: "user", ide, when: nextDate() })
      await engine.recordReading({
        session: sid,
        requests: [{ title: `Work by ${sid}`, "requested-action": "Check", "expected-result": "Checked", taskId: shortId }],
      })
    }

    const res = await work.closeTask({ taskId: task.id, resolution: "completed", sessionId: callerSession })
    assert.equal(res.ok, true)

    // Only the provably dead session was concluded.
    assert.equal(res.concludedStaleRequests?.length, 1)
    assert.equal(res.concludedStaleRequests?.[0]?.session, deadSession)
    assert.equal((await engine.viewOpen(deadSession)).length, 0)

    // Live busy, live idle, and unknown sessions were ALL left untouched and surfaced in openLinkedRequests.
    assert.equal((await engine.viewOpen(liveBusySession)).length, 1)
    assert.equal((await engine.viewOpen(liveIdleSession)).length, 1)
    assert.equal((await engine.viewOpen(unknownSession)).length, 1)

    const surfaced = res.openLinkedRequests ?? []
    assert.equal(surfaced.length, 3)
    const bySession = new Map(surfaced.map((item) => [item.session, item]))
    assert.equal(bySession.get(liveBusySession)?.processState, "running-busy")
    assert.equal(bySession.get(liveIdleSession)?.processState, "running-idle")
    assert.equal(bySession.get(unknownSession)?.processState, "unknown")
    assert.ok(surfaced.every((item) => item.wayOut.includes("rattorney request open --triage")))

    // Also verify probe failure fails closed (never concludes when inspectLiveSessions throws).
    const workProbeFails = new WorkEngine(store, undefined, {
      staleTaskRequestDeps: {
        inspectLiveSessions: async () => {
          throw new Error("probe unavailable")
        },
      },
    })
    const task2 = (await workProbeFails.createTask({ project: "rattorney", title: "Probe fail closed" })).value!
    await engine.recordPrompt({ session: "unprobed-2", prompt: "Inspect", origin: "user", ide: "claude-code", when: nextDate() })
    await engine.recordReading({
      session: "unprobed-2",
      requests: [{ title: "Unprobed work", "requested-action": "Check", "expected-result": "Ok", taskId: task2.id }],
    })
    const res2 = await workProbeFails.closeTask({ taskId: task2.id, resolution: "completed", sessionId: callerSession })
    assert.equal(res2.ok, true)
    assert.equal(res2.concludedStaleRequests, undefined)
    assert.equal(res2.openLinkedRequests?.length, 1)
    assert.equal(res2.openLinkedRequests?.[0]?.processState, "unknown")
    assert.equal((await engine.viewOpen("unprobed-2")).length, 1)
  })

  it("never closes an open task as a side effect when concluding a stale request directly", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)
    const session = "dead-direct-conclude"

    const task = (await work.createTask({ project: "rattorney", title: "Legitimately open task" })).value!
    await engine.recordPrompt({ session, prompt: "Start work", origin: "user", ide: "antigravity", when: nextDate() })
    const read = await engine.recordReading({
      session,
      requests: [{ title: "Stale request", "requested-action": "Work", "expected-result": "Done", taskId: task.id }],
    })
    const reqId = read.raisedIds![0]!

    // Concluding via closeRequests never closes the linked open task.
    const dec = await engine.closeRequests({ requestIds: [reqId], kind: "superseded", reason: "stale" })
    assert.deepEqual(dec.closed, [reqId])
    assert.equal((await engine.viewOpen(session)).length, 0)
    const taskAfter = await work.getTask(task.id)
    assert.equal(taskAfter?.status, "open", "open task must stay open when its linked request is concluded")
  })

  it("reports remaining open requests of removed session worktrees in rattorney worktree clean --apply without mutating requests or tasks", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-wt-clean-open-req-")))
    try {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "clean@test",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "clean@test",
      }
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: gitEnv, stdio: "ignore" })
      writeFileSync(join(dir, "README.md"), "hello\n", "utf8")
      execFileSync("git", ["add", "README.md"], { cwd: dir, env: gitEnv, stdio: "ignore" })
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: gitEnv, stdio: "ignore" })

      const wtSession = "dead-wt-session-42"
      const wtPath = join(dir, ".worktrees", wtSession)
      execFileSync("git", ["worktree", "add", "-b", `session/${wtSession}`, wtPath, "main"], {
        cwd: dir,
        env: gitEnv,
        stdio: "ignore",
      })
      recordWorktreeSession(wtPath, wtSession)

      const store = new MemoryStore()
      const work = new WorkEngine(store)
      const engine = new RequestContractEngine(store, work)
      const task = (await work.createTask({ project: "rattorney", title: "Open task in cleaned wt" })).value!
      await engine.recordPrompt({ session: wtSession, prompt: "Work in wt", origin: "user", ide: "antigravity", when: nextDate() })
      const read = await engine.recordReading({
        session: wtSession,
        requests: [{ title: "Orphaned wt request", "requested-action": "Do thing", "expected-result": "Done", taskId: task.id }],
      })
      const reqId = read.raisedIds![0]!

      // Unit helper check.
      const found = await findOpenRequestsForRemovedWorktrees(store, [
        { path: wtPath, branch: `session/${wtSession}`, sessionId: wtSession },
      ])
      assert.equal(found.length, 1)
      assert.equal(found[0]!.requestId, reqId)
      assert.equal(found[0]!.session, wtSession)

      // End-to-end CLI command check (`--apply --untouched-age 0 --json`).
      const captured: string[] = []
      const origWrite = process.stdout.write.bind(process.stdout)
      process.stdout.write = ((chunk: unknown) => {
        captured.push(String(chunk))
        return true
      }) as typeof process.stdout.write
      let code = -1
      try {
        code = await runWorktreeCleanCommand(dir, ["--apply", "--untouched-age", "0", "--json"], store)
      } finally {
        process.stdout.write = origWrite
      }
      assert.equal(code, 0)
      const parsed = JSON.parse(captured.join("")) as {
        removed: string[]
        openRequestsOfRemovedSessions?: Array<{ requestId: string; session: string; taskId?: string }>
      }
      assert.equal(parsed.removed.length, 1)
      assert.equal(parsed.openRequestsOfRemovedSessions?.length, 1)
      assert.equal(parsed.openRequestsOfRemovedSessions?.[0]?.requestId, reqId)
      assert.equal(parsed.openRequestsOfRemovedSessions?.[0]?.session, wtSession)

      // Strictly read-only: both the open request and the open task remain untouched!
      assert.equal((await engine.viewOpen(wtSession)).length, 1)
      assert.equal((await work.getTask(task.id))?.status, "open")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
