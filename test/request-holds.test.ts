// Proves WF-RAT-05: persistent open and lifted request holds across turns and sessions.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import {
  applyApprovedDecision,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

function makeMcpEnv(t: TestContext, store: MemoryStore, work: WorkEngine, defaultSession: string): {
  readonly deps: RattorneyMcpDeps
  readonly call: (name: string, args: Record<string, unknown>, session?: string) => Promise<{ ok: boolean; text: string }>
} {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-holds-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...process.env, CMONIQ_WORK_FOCUS_STATE_DIR: dir, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const engine = new RequestContractEngine(store, work)
  const deps: RattorneyMcpDeps = { engine, store, work, defaultSession, env, warn: () => {} }
  const call = async (name: string, args: Record<string, unknown>, session = defaultSession) => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { session, ...args } } },
      deps,
    )
    const result = res?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
    const text = result?.content?.[0]?.text ?? res?.error?.message ?? ""
    const ok = !res?.error && result?.isError !== true
    return { ok, text }
  }
  return { deps, call }
}

function parseTrailingAck(text: string): Record<string, unknown> {
  const lines = text.trim().split("\n")
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim()
    if (line.startsWith("{") && line.endsWith("}")) {
      return JSON.parse(line) as Record<string, unknown>
    }
  }
  throw new Error(`No trailing JSON ack in:\n${text}`)
}

test("importer migration replay end-to-end across session handoff, draft review, and lifting with provenance (SRQ-RAT-226, SRQ-RAT-209)", async (t) => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const { deps, call } = makeMcpEnv(t, store, work, "ses-a")

  const created = await work.createTask({
    title: "Fix importer and document migration",
    project: "rattorney",
    body: "Fix importer, write docs, draft migration, wait before running migration.",
    verification: [{ check: "Importer unit tests pass" }, { check: "Migration executed after developer sign-off" }],
  })
  assert.equal(created.ok, true)
  const taskId = created.value!.id

  // Session A claims task and records reading with hold "run the migration".
  const claimA = await call("claim_task", { id: taskId }, "ses-a")
  assert.equal(claimA.ok, true)

  await deps.engine.recordPrompt({
    session: "ses-a",
    prompt: "Fix the import and document it. Show me the migration before running it.",
    origin: "user",
  })
  const readA = await call(
    "read_request",
    {
      requests: [
        {
          title: "Fix importer and draft migration",
          "requested-action": "Fix the importer, draft the migration SQL, and write the documentation",
          "expected-result": "Importer tests pass, migration draft and docs are ready for review",
          holds: ["run the migration"],
        },
      ],
    },
    "ses-a",
  )
  assert.equal(readA.ok, true)
  assert.match(readA.text, /Open hold\(s\): "run the migration"/)
  const ackA = parseTrailingAck(readA.text) as {
    requests: Array<{ id: string }>
    openHolds?: Array<{ requestId: string; operation: string }>
  }
  const reqAId = ackA.requests[0]!.id
  assert.equal(ackA.openHolds?.length, 1)
  assert.equal(ackA.openHolds?.[0]?.operation, "run the migration")
  assert.equal(ackA.openHolds?.[0]?.requestId, reqAId)

  // Recorded-fact non-gate semantics: edits and shell commands remain ungated while hold is open.
  const writeGate = await deps.engine.checkGate({
    session: "ses-a",
    tool: "edit_file",
    input: { path: "src/importer.ts" },
  })
  assert.equal(writeGate.allowed, true)
  const shellGate = await deps.engine.checkGate({
    session: "ses-a",
    tool: "run_command",
    input: { command: "npm run migrate" },
  })
  assert.equal(shellGate.allowed, true)

  // Session A validates the allowed work; reply contents surface Open holds + ACTION REQUIRED.
  const valA = await call(
    "validate_request",
    { request: reqAId, verdict: "completed", evidence: "Importer fixed, migration drafted, docs written" },
    "ses-a",
  )
  assert.equal(valA.ok, true)
  assert.match(valA.text, /\*\*Open holds\*\*/)
  assert.match(valA.text, /- \*\*Fix importer and draft migration:\*\* `run the migration` \(held — awaits developer answer\)/)
  assert.match(valA.text, /Close with `ACTION REQUIRED — do not close yet` \(an open hold awaits the developer's answer: "run the migration"\)\./)

  // Validating completed did NOT lift the hold.
  const openHoldsAfterVal = await deps.engine.listRequestHolds({ taskId })
  assert.equal(openHoldsAfterVal.ok, true)
  assert.equal(openHoldsAfterVal.ok && openHoldsAfterVal.holds.length, 1)
  assert.equal(openHoldsAfterVal.ok && openHoldsAfterVal.holds[0]!.state, "open")

  // Session A hands off the task via release_task; handoff output surfaces openHolds without lifting it.
  const releaseA = await call(
    "release_task",
    {
      id: taskId,
      handoff: { to: "agent", summary: "Importer and migration draft ready; waiting for migration sign-off." },
    },
    "ses-a",
  )
  assert.equal(releaseA.ok, true)
  const releaseJson = JSON.parse(releaseA.text) as { openHolds?: Array<{ operation: string; requestId: string }> }
  assert.equal(releaseJson.openHolds?.length, 1)
  assert.equal(releaseJson.openHolds?.[0]?.operation, "run the migration")

  // Session B views the task via MCP get_task, CLI task show, and CLI task show --md.
  const getTaskB = await call("get_task", { id: taskId }, "ses-b")
  assert.equal(getTaskB.ok, true)
  const getTaskJson = parseMarkedJson(getTaskB.text) as { openHolds?: Array<{ operation: string; requestId: string }> }
  assert.equal(getTaskJson.openHolds?.length, 1)
  assert.equal(getTaskJson.openHolds?.[0]?.operation, "run the migration")

  const cliShowJson = await runCliCapture(["task", "show", taskId], store)
  assert.equal(cliShowJson.code, 0)
  const cliShowParsed = parseMarkedJson(cliShowJson.out) as { openHolds?: Array<{ operation: string }> }
  assert.equal(cliShowParsed.openHolds?.[0]?.operation, "run the migration")

  const cliShowMd = await runCliCapture(["task", "show", taskId, "--md"], store)
  assert.equal(cliShowMd.code, 0)
  assert.match(cliShowMd.out, /## Open holds/)
  assert.match(cliShowMd.out, new RegExp(`- run the migration \\(${reqAId}, opened `))

  // Session B claims the task; claim answer surfaces openHolds.
  const claimB = await call("claim_task", { id: taskId }, "ses-b")
  assert.equal(claimB.ok, true)
  const claimBJson = JSON.parse(claimB.text) as { openHolds?: Array<{ operation: string }> }
  assert.equal(claimBJson.openHolds?.[0]?.operation, "run the migration")

  // Session B reads a draft-review prompt: reading answer names "run the migration" as open,
  // and reviewing a draft does NOT lift the hold.
  await deps.engine.recordPrompt({
    session: "ses-b",
    prompt: "I reviewed the migration draft; please add a rollback note to the draft.",
    origin: "user",
  })
  const readBReview = await call(
    "read_request",
    {
      requests: [
        {
          title: "Add rollback note to migration draft",
          "requested-action": "Document rollback steps in the migration draft",
          "expected-result": "Rollback section added to migration draft",
        },
      ],
    },
    "ses-b",
  )
  assert.equal(readBReview.ok, true)
  assert.match(readBReview.text, /Open hold\(s\): "run the migration"/)
  const ackBReview = parseTrailingAck(readBReview.text) as {
    requests: Array<{ id: string }>
    openHolds?: Array<{ operation: string; requestId: string }>
  }
  assert.equal(ackBReview.openHolds?.[0]?.operation, "run the migration")
  assert.equal(ackBReview.openHolds?.[0]?.requestId, reqAId)

  const valBReview = await call(
    "validate_request",
    { request: ackBReview.requests[0]!.id, verdict: "completed", evidence: "Rollback section added" },
    "ses-b",
  )
  assert.equal(valBReview.ok, true)
  assert.match(valBReview.text, /\*\*Open holds\*\*/)
  assert.match(valBReview.text, /`run the migration`/)
  assert.match(valBReview.text, /Close with `ACTION REQUIRED — do not close yet`/)

  // Developer explicitly authorizes running the migration; Session B lifts cross-session in read_request.
  const liftingMsg = await deps.engine.recordPrompt({
    session: "ses-b",
    prompt: "Migration SQL and rollback look good, run it now.",
    origin: "user",
  })
  const readBLift = await call(
    "read_request",
    {
      liftHolds: [
        {
          request: reqAId,
          operation: "  Run   the Migration ",
          answer: "Migration SQL and rollback look good, run it now.",
        },
      ],
      requests: [
        {
          title: "Execute approved migration",
          "requested-action": "Run the approved database migration",
          "expected-result": "Migration completes with zero errors",
        },
      ],
    },
    "ses-b",
  )
  assert.equal(readBLift.ok, true)
  assert.match(readBLift.text, new RegExp(`Lifted hold\\(s\\): "run the migration" \\(${reqAId}, source=message:${liftingMsg.id}\\)`))
  assert.doesNotMatch(readBLift.text, /Open hold\(s\):/)
  const ackBLift = parseTrailingAck(readBLift.text) as {
    requests: Array<{ id: string }>
    openHolds?: unknown[]
    liftedHolds?: Array<{ operation: string; requestId: string; answer: string; source: { kind: string; messageId: string; session: string; origin: string } }>
  }
  assert.equal(ackBLift.openHolds, undefined)
  assert.equal(ackBLift.liftedHolds?.length, 1)
  assert.deepEqual(ackBLift.liftedHolds?.[0]?.source, {
    kind: "message",
    messageId: liftingMsg.id,
    session: "ses-b",
    origin: "user",
  })

  // Lifted hold is retained on RequestEntry and disappears from openHolds everywhere.
  const storedRecordA = await store.findMessageByRequestId(reqAId)
  const storedHold = storedRecordA?.requests.find((r) => r.id === reqAId)?.holds?.[0]
  assert.ok(storedHold)
  assert.equal(storedHold.state, "lifted")
  assert.equal(storedHold.answer, "Migration SQL and rollback look good, run it now.")
  assert.deepEqual(storedHold.source, {
    kind: "message",
    messageId: liftingMsg.id,
    session: "ses-b",
    origin: "user",
  })
  assert.ok(storedHold.liftedAt)

  const getTaskAfterLift = parseMarkedJson((await call("get_task", { id: taskId }, "ses-b")).text) as { openHolds?: unknown }
  assert.equal(getTaskAfterLift.openHolds, undefined)

  const cliShowMdAfterLift = await runCliCapture(["task", "show", taskId, "--md"], store)
  assert.doesNotMatch(cliShowMdAfterLift.out, /## Open holds/)

  const cliListOpen = await runCliCapture(["request", "hold", "list", "--task", taskId], store)
  assert.equal(cliListOpen.code, 0)
  assert.deepEqual((JSON.parse(cliListOpen.out) as { holds: unknown[] }).holds, [])

  const cliListAll = await runCliCapture(["request", "hold", "list", "--task", taskId, "--all"], store)
  assert.equal(cliListAll.code, 0)
  const allHolds = (JSON.parse(cliListAll.out) as { holds: Array<{ state: string; answer?: string; source?: { messageId?: string } }> }).holds
  assert.equal(allHolds.length, 1)
  assert.equal(allHolds[0]!.state, "lifted")
  assert.equal(allHolds[0]!.answer, "Migration SQL and rollback look good, run it now.")
  assert.equal(allHolds[0]!.source?.messageId, liftingMsg.id)

  // Reply contents after lifting no longer include Open holds or ACTION REQUIRED.
  const valBLift = await call(
    "validate_request",
    { request: ackBLift.requests[0]!.id, verdict: "completed", evidence: "Migration succeeded" },
    "ses-b",
  )
  assert.equal(valBLift.ok, true)
  assert.doesNotMatch(valBLift.text, /\*\*Open holds\*\*/)
  assert.doesNotMatch(valBLift.text, /ACTION REQUIRED/)
})

test("replay covers changed request (file format change preserves unrelated decisions and open hold) and failed activation (landed revision preserved, repair pending)", async (t) => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const { deps, call } = makeMcpEnv(t, store, work, "ses-change")

  const created = await work.createTask({
    title: "Importer format revision and deployment",
    project: "rattorney",
    verification: [{ check: "Importer handles format" }, { check: "Activation verified" }],
  })
  const taskId = created.value!.id
  const claim1 = await work.claimTask({
    taskId,
    sessionId: "ses-change",
    branch: "session/ses-change",
    worktree: "/tmp/wt-ses-change",
  })
  assert.equal(claim1.ok, true)

  // Turn 1: two requests — docs (unrelated decision) and importer (with open hold).
  await deps.engine.recordPrompt({
    session: "ses-change",
    prompt: "Document the CLI flags and fix the CSV importer. Show me the migration before running it.",
    origin: "user",
  })
  const r1 = await call(
    "read_request",
    {
      requests: [
        {
          title: "Document CLI flags",
          "requested-action": "Add CLI flag reference to README",
          "expected-result": "CLI flags are documented",
        },
        {
          title: "Fix CSV importer",
          "requested-action": "Fix CSV parsing and draft migration",
          "expected-result": "CSV importer tests pass and migration is drafted",
          holds: ["run the migration"],
        },
      ],
    },
    "ses-change",
  )
  assert.equal(r1.ok, true)
  const [reqDocs, reqImporter] = (parseTrailingAck(r1.text) as { requests: Array<{ id: string }> }).requests.map((r) => r.id)
  await call("validate_request", { request: reqDocs, verdict: "completed", evidence: "README updated" }, "ses-change")
  await call("validate_request", { request: reqImporter, verdict: "judgement-needed", evidence: "CSV parser ready" }, "ses-change")

  // Turn 2: developer accepts docs and changes the file format from CSV to JSONL.
  await deps.engine.recordPrompt({
    session: "ses-change",
    prompt: "Docs look great. Actually, switch the input file format from CSV to JSONL.",
    origin: "user",
  })
  const r2 = await call(
    "read_request",
    {
      decisions: [
        { request: reqDocs, kind: "accepted" },
        { request: reqImporter, kind: "superseded" },
      ],
      requests: [
        {
          title: "Switch importer to JSONL",
          continues: reqImporter,
          "requested-action": "Update importer to parse JSONL instead of CSV and re-verify tests",
          "expected-result": "JSONL importer tests pass with new fixture",
        },
      ],
    },
    "ses-change",
  )
  assert.equal(r2.ok, true)
  // Continuation chain keeps the open hold visible even though the request was revised.
  assert.match(r2.text, /Open hold\(s\): "run the migration"/)
  const reqJsonl = (parseTrailingAck(r2.text) as { requests: Array<{ id: string }> }).requests[0]!.id

  // Unrelated decision (docs accepted) is preserved; CSV request superseded by JSONL continuation; hold stays open!
  const rec1 = await store.findMessageByRequestId(reqDocs!)
  assert.equal(rec1?.requests.find((r) => r.id === reqDocs)?.decision?.kind, "accepted")
  assert.equal(rec1?.requests.find((r) => r.id === reqImporter)?.decision?.kind, "superseded")
  assert.equal(rec1?.requests.find((r) => r.id === reqImporter)?.holds?.[0]?.state, "open")

  // Re-validating JSONL importer still surfaces the open hold and settled decisions in reply contents.
  const val2 = await call(
    "validate_request",
    { request: reqJsonl, verdict: "completed", evidence: "JSONL importer tests pass" },
    "ses-change",
  )
  assert.equal(val2.ok, true)
  assert.match(val2.text, /\*\*Document CLI flags\*\* \(accepted\)/)
  assert.match(val2.text, /\*\*Fix CSV importer\*\* \(superseded\)/)
  assert.match(val2.text, /\*\*Open holds\*\*/)
  assert.match(val2.text, /`run the migration`/)
  assert.match(val2.text, /Close with `ACTION REQUIRED — do not close yet`/)

  // Failed activation after merge: landed revision is preserved, repair/activation is pending.
  const headSha = "a".repeat(40)
  const landedSha = "b".repeat(40)
  const deliveryRes = await work.updateTask(
    taskId,
    {
      delivery: {
        next: "activate",
        branch: "session/ses-change",
        worktree: "/tmp/wt-ses-change",
        headSha,
        landedSha,
        landedCommits: [landedSha],
        recordedBy: "land",
        retryRefresh: true,
      },
    },
    { sessionId: "ses-change", attempt: 1 },
  )
  assert.equal(deliveryRes.ok, true)

  // Handoff to successor after failed activation.
  const handoffCli = await runCliCapture(
    [
      "task",
      "handoff",
      taskId,
      "--session",
      "ses-change",
      "--to",
      "agent",
      "--summary",
      "Merge landed; service activation failed and needs repair before migration.",
    ],
    store,
  )
  assert.equal(handoffCli.code, 0)
  const handoffOut = JSON.parse(handoffCli.out) as {
    delivery?: { next: string; landedSha?: string; landedCommits?: string[]; retryRefresh?: boolean }
    openHolds?: Array<{ operation: string }>
  }
  assert.equal(handoffOut.delivery?.next, "activate")
  assert.equal(handoffOut.delivery?.landedSha, landedSha)
  assert.deepEqual(handoffOut.delivery?.landedCommits, [landedSha])
  assert.equal(handoffOut.delivery?.retryRefresh, true)
  assert.equal(handoffOut.openHolds?.[0]?.operation, "run the migration")

  // Successor inspecting the task sees both the preserved landed revision (repair pending) and the open hold.
  const successorView = parseMarkedJson((await call("get_task", { id: taskId }, "ses-repair")).text) as {
    delivery?: { next: string; landedSha?: string; retryRefresh?: boolean }
    openHolds?: Array<{ operation: string }>
  }
  assert.equal(successorView.delivery?.next, "activate")
  assert.equal(successorView.delivery?.landedSha, landedSha)
  assert.equal(successorView.delivery?.retryRefresh, true)
  assert.equal(successorView.openHolds?.[0]?.operation, "run the migration")
})

test("mid-turn add_request_hold, standalone lift_request_hold (messageId & decision approvalId), CLI parity, and query views (SRQ-RAT-226)", async (t) => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const { deps, call } = makeMcpEnv(t, store, work, "ses-1")

  const created = await work.createTask({ title: "Database maintenance", project: "rattorney" })
  const taskId = created.value!.id
  await work.claimTask({ taskId, sessionId: "ses-1" })

  await deps.engine.recordPrompt({ session: "ses-1", prompt: "Inspect schema and prepare cleanup.", origin: "user" })
  const read1 = await call(
    "read_request",
    {
      requests: [
        {
          title: "Prepare schema cleanup",
          "requested-action": "Analyze unused tables and draft cleanup script",
          "expected-result": "Cleanup script is drafted",
        },
      ],
    },
    "ses-1",
  )
  assert.equal(read1.ok, true)
  const reqId = (parseTrailingAck(read1.text) as { requests: Array<{ id: string }> }).requests[0]!.id

  // Mid-turn add via MCP (defaults to single open request of governing message).
  const addMcp = await call("add_request_hold", { operation: "drop legacy_events table" }, "ses-1")
  assert.equal(addMcp.ok, true)
  assert.match(addMcp.text, /Open hold "drop legacy_events table" recorded/)

  // Mid-turn add via CLI with explicit --request.
  const addCli = await runCliCapture(
    ["request", "hold", "add", "--session", "ses-1", "--request", reqId, "--operation", "vacuum full database"],
    store,
  )
  assert.equal(addCli.code, 0)
  const addCliJson = JSON.parse(addCli.out) as { ok: boolean; hold: { operation: string; state: string } }
  assert.equal(addCliJson.ok, true)
  assert.equal(addCliJson.hold.operation, "vacuum full database")
  assert.equal(addCliJson.hold.state, "open")

  // Query views include stored holds: list_open_requests, get_request_thread, list_session_requests --reading, request hold list.
  const openRes = JSON.parse((await call("list_open_requests", {}, "ses-1")).text) as {
    open: Array<{ id: string; holds?: Array<{ operation: string; state: string }> }>
  }
  assert.equal(openRes.open.find((r) => r.id === reqId)?.holds?.length, 2)

  const threadRes = JSON.parse((await call("get_request_thread", { request: reqId }, "ses-1")).text) as {
    chain: Array<{ request: { id: string; holds?: Array<{ operation: string }> } }>
  }
  assert.equal(threadRes.chain[0]?.request.holds?.length, 2)

  const sessionRes = JSON.parse((await call("list_session_requests", { reading: true }, "ses-1")).text) as {
    messages: Array<{ requests?: Array<{ id: string; holds?: Array<{ operation: string }> }> }>
  }
  assert.equal(sessionRes.messages[0]?.requests?.[0]?.holds?.length, 2)

  // Lift hold #1 via standalone MCP lift_request_hold citing an explicit non-program messageId from another session.
  const explicitMsg = await deps.engine.recordPrompt({
    session: "ses-2",
    prompt: "Approved dropping legacy_events.",
    origin: "user",
  })
  const liftByMsg = await call(
    "lift_request_hold",
    {
      request: reqId,
      operation: "drop legacy_events table",
      answer: "Approved dropping legacy_events.",
      messageId: explicitMsg.id,
    },
    "ses-2",
  )
  assert.equal(liftByMsg.ok, true)
  const liftByMsgAck = parseTrailingAck(liftByMsg.text) as {
    hold: { state: string; source: { kind: string; messageId: string; session: string; origin: string } }
  }
  assert.equal(liftByMsgAck.hold.state, "lifted")
  assert.deepEqual(liftByMsgAck.hold.source, {
    kind: "message",
    messageId: explicitMsg.id,
    session: "ses-2",
    origin: "user",
  })

  // Record a decision note on the linked task, then lift hold #2 via CLI `request hold lift --approval`.
  await work.releaseTask({ taskId, sessionId: "ses-1" })
  const decision = await applyApprovedDecision(store, {
    taskId,
    approvalId: "appr-vacuum-001",
    contentHash: "c".repeat(64),
    noteText: "Approved off-peak vacuum full.",
  })
  assert.equal(decision.ok, true)

  const liftByApprovalCli = await runCliCapture(
    [
      "request",
      "hold",
      "lift",
      "--session",
      "ses-2",
      "--request",
      reqId,
      "--operation",
      "VACUUM FULL DATABASE",
      "--answer",
      "Approved off-peak vacuum full.",
      "--approval",
      "appr-vacuum-001",
    ],
    store,
  )
  assert.equal(liftByApprovalCli.code, 0)
  const liftApprovalJson = JSON.parse(liftByApprovalCli.out) as {
    ok: boolean
    hold: { state: string; source: { kind: string; approvalId: string; taskId: string } }
  }
  assert.equal(liftApprovalJson.ok, true)
  assert.equal(liftApprovalJson.hold.state, "lifted")
  assert.deepEqual(liftApprovalJson.hold.source, {
    kind: "decision",
    approvalId: "appr-vacuum-001",
    taskId,
  })
})
