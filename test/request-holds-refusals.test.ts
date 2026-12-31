import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import {
  createReadBudgetTool,
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { runCliCapture } from "./work-cli-helpers.js"

function makeMcpEnv(t: TestContext, store: MemoryStore, work: WorkEngine, defaultSession: string): {
  readonly deps: RattorneyMcpDeps
  readonly call: (name: string, args: Record<string, unknown>, session?: string) => Promise<{ ok: boolean; text: string }>
} {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-holds-ref-"))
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
    if (line.startsWith("{") && line.endsWith("}")) return JSON.parse(line) as Record<string, unknown>
  }
  throw new Error(`No trailing JSON ack in:\n${text}`)
}

function archiveLines(dir: string): string[] {
  const files: string[] = []
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".log") && !entry.name.endsWith("_csummary.log")) files.push(full)
    }
  }
  walk(dir)
  return files.flatMap((file) => readFileSync(file, "utf8").split("\n"))
}

test("open holds are never lifted implicitly by conclusion, commit approval, or no-reply default expiry; terminal-task exclusion and SAFE TO CLOSE gate work (SRQ-RAT-226, SRQ-RAT-209)", async (t) => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const { deps, call } = makeMcpEnv(t, store, work, "ses-inv")

  const taskDone = (await work.createTask({ title: "Old finished task", project: "rattorney" })).value!
  const taskActive = (await work.createTask({ title: "Current task", project: "rattorney" })).value!

  await deps.engine.recordPrompt({ session: "ses-inv", prompt: "Finish old task.", origin: "user" })
  const oldRead = await call(
    "read_request",
    {
      requests: [
        {
          title: "Old work",
          taskId: taskDone.id,
          "requested-action": "Finish old work",
          "expected-result": "Old work done",
          holds: ["old terminal hold"],
        },
      ],
    },
    "ses-inv",
  )
  assert.equal(oldRead.ok, true)
  const oldReqId = (parseTrailingAck(oldRead.text) as { requests: Array<{ id: string }> }).requests[0]!.id
  await work.closeTask({ taskId: taskDone.id, resolution: "completed", sessionId: "ses-inv", force: true })

  await deps.engine.recordPrompt({ session: "ses-inv", prompt: "Prepare active change.", origin: "user" })
  const activeRead = await call(
    "read_request",
    {
      requests: [
        {
          title: "Active work",
          taskId: taskActive.id,
          "requested-action": "Prepare active change",
          "expected-result": "Active change prepared",
          holds: ["deploy active change"],
        },
      ],
    },
    "ses-inv",
  )
  assert.equal(activeRead.ok, true)
  assert.match(activeRead.text, /deploy active change/)
  assert.doesNotMatch(activeRead.text, /old terminal hold/)
  const activeReqId = (parseTrailingAck(activeRead.text) as { requests: Array<{ id: string }> }).requests[0]!.id

  const valWithDefault = await call(
    "validate_request",
    {
      request: activeReqId,
      verdict: "judgement-needed",
      evidence: "Ready for review",
      onNoReply: { kind: "accepted", reason: "keep drafted config", onSessionEnd: true },
    },
    "ses-inv",
  )
  assert.equal(valWithDefault.ok, true)
  assert.match(valWithDefault.text, /Close with `ACTION REQUIRED — do not close yet`/)
  assert.doesNotMatch(valWithDefault.text, /SAFE TO CLOSE/)
  assert.doesNotMatch(valWithDefault.text, /old terminal hold/)

  await deps.engine.expireSessionNoReplyDefaults("ses-inv")
  const afterExpiry = (await store.findMessageByRequestId(activeReqId))?.requests.find((r) => r.id === activeReqId)
  assert.equal(afterExpiry?.decision?.kind, "accepted")
  assert.equal(afterExpiry?.holds?.[0]?.state, "open")

  await call("close_requests", { requestIds: [oldReqId], kind: "superseded" }, "ses-inv")
  const afterClose = (await store.findMessageByRequestId(oldReqId))?.requests.find((r) => r.id === oldReqId)
  assert.equal(afterClose?.decision?.kind, "superseded")
  assert.equal(afterClose?.holds?.[0]?.state, "open")

  await deps.engine.recordPrompt({ session: "ses-commit", prompt: "Commit prep.", origin: "user" })
  const commitRead = await call(
    "read_request",
    {
      requests: [
        {
          title: "Commit prep",
          "requested-action": "Prepare commit",
          "expected-result": "Commit prepared",
          holds: ["push to production"],
        },
      ],
    },
    "ses-commit",
  )
  const commitReqId = (parseTrailingAck(commitRead.text) as { requests: Array<{ id: string }> }).requests[0]!.id
  await call("validate_request", { request: commitReqId, verdict: "completed", evidence: "ok" }, "ses-commit")
  await deps.engine.concludeByCommit({ requestId: commitReqId, sessionId: "ses-commit", commitSha: "d".repeat(40) })
  const afterCommit = (await store.findMessageByRequestId(commitReqId))?.requests.find((r) => r.id === commitReqId)
  assert.equal(afterCommit?.holds?.[0]?.state, "open")

  await deps.engine.recordPrompt({ session: "ses-inv", prompt: "Deploy approved; also review formatting.", origin: "user" })
  const liftAndAsk = await call(
    "read_request",
    {
      liftHolds: [{ request: activeReqId, operation: "deploy active change", answer: "Deploy approved." }],
      requests: [
        {
          title: "Review formatting",
          taskId: taskActive.id,
          "requested-action": "Format touched files",
          "expected-result": "Formatting matches repo style",
        },
      ],
    },
    "ses-inv",
  )
  assert.equal(liftAndAsk.ok, true)
  const fmtReqId = (parseTrailingAck(liftAndAsk.text) as { requests: Array<{ id: string }> }).requests[0]!.id
  const safeReply = await call(
    "validate_request",
    {
      request: fmtReqId,
      verdict: "judgement-needed",
      evidence: "Formatted cleanly",
      onNoReply: { kind: "accepted", reason: "keep formatted files", onSessionEnd: true },
    },
    "ses-inv",
  )
  assert.equal(safeReply.ok, true)
  assert.match(safeReply.text, /Close with `SAFE TO CLOSE — no reply defaults to/)
  assert.doesNotMatch(safeReply.text, /ACTION REQUIRED/)
})

test("refusal matrix refuses invalid holds, duplicates, program origin, bad provenance, unknown keys, and refuses readings whole across MCP and CLI (SRQ-RAT-226, SRQ-RAT-143)", async (t) => {
  const logDir = mkdtempSync(join(tmpdir(), "rattorney-hold-refusals-"))
  t.after(() => rmSync(logDir, { recursive: true, force: true }))
  setLogger(createRattorneyLogger({ dir: logDir, env: {} }))
  t.after(() => closeLogger())

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const { deps, call } = makeMcpEnv(t, store, work, "ses-refuse")

  await deps.engine.recordPrompt({ session: "ses-refuse", prompt: "Setup request.", origin: "user" })

  const badHolds = await call(
    "read_request",
    {
      requests: [
        {
          title: "Bad holds",
          "requested-action": "Test bad hold values",
          "expected-result": "All bad hold values refused",
          holds: ["   ", "x".repeat(241), "bad\0op", "Run the migration", "  run   the  migration "],
        },
      ],
    },
    "ses-refuse",
  )
  assert.equal(badHolds.ok, false)
  assert.match(badHolds.text, /Reading rejected/)
  assert.match(badHolds.text, /empty/)
  assert.match(badHolds.text, /241 characters/)
  assert.match(badHolds.text, /NUL/)
  assert.match(badHolds.text, /duplicates/)
  assert.equal((await deps.engine.governingRecord("ses-refuse"))?.requests.length, 0)

  const validRead = await call(
    "read_request",
    {
      requests: [
        {
          title: "Valid held request",
          "requested-action": "Draft migration",
          "expected-result": "Migration drafted",
          holds: ["run the migration"],
        },
      ],
    },
    "ses-refuse",
  )
  assert.equal(validRead.ok, true)
  const reqId = (parseTrailingAck(validRead.text) as { requests: Array<{ id: string }> }).requests[0]!.id

  const dupAddMcp = await call("add_request_hold", { request: reqId, operation: "  RUN   THE MIGRATION " }, "ses-refuse")
  assert.equal(dupAddMcp.ok, false)
  assert.match(dupAddMcp.text, /duplicate/i)

  const dupAddCli = await runCliCapture(
    ["request", "hold", "add", "--session", "ses-refuse", "--request", reqId, "--operation", "run the migration"],
    store,
  )
  assert.equal(dupAddCli.code, 1)
  assert.match(dupAddCli.out, /duplicate/i)

  const unknownAddKey = await call("add_request_hold", { operation: "valid op", extraField: true }, "ses-refuse")
  assert.equal(unknownAddKey.ok, false)
  assert.match(unknownAddKey.text, /extraField/)

  const unknownLiftKey = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "ok", bogus: 1 },
    "ses-refuse",
  )
  assert.equal(unknownLiftKey.ok, false)
  assert.match(unknownLiftKey.text, /bogus/)

  const progMsg = await deps.engine.recordPrompt({ session: "ses-prog", prompt: "Automated timer wakeup.", origin: "program" })
  const progReadingLift = await call(
    "read_request",
    {
      liftHolds: [{ request: reqId, operation: "run the migration", answer: "Timer says go" }],
      requests: [{ title: "Automated check", "requested-action": "Check timer", "expected-result": "Timer checked" }],
    },
    "ses-prog",
  )
  assert.equal(progReadingLift.ok, false)
  assert.match(progReadingLift.text, /origin "program"/)
  assert.equal((await deps.engine.governingRecord("ses-prog"))?.requests.length, 0)

  const progStandaloneLift = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "Timer says go" },
    "ses-prog",
  )
  assert.equal(progStandaloneLift.ok, false)
  assert.match(progStandaloneLift.text, /origin "program"/)

  const progExplicitMsgLift = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "Timer says go", messageId: progMsg.id },
    "ses-refuse",
  )
  assert.equal(progExplicitMsgLift.ok, false)
  assert.match(progExplicitMsgLift.text, /origin "program"/)

  const bothProv = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "ok", messageId: "msg:1", approvalId: "appr-1" },
    "ses-refuse",
  )
  assert.equal(bothProv.ok, false)
  assert.match(bothProv.text, /either messageId or approvalId/i)

  const unknownMsg = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "ok", messageId: "msg:missing" },
    "ses-refuse",
  )
  assert.equal(unknownMsg.ok, false)
  assert.match(unknownMsg.text, /msg:missing/)

  const unlinkedApproval = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "ok", approvalId: "appr-missing" },
    "ses-refuse",
  )
  assert.equal(unlinkedApproval.ok, false)
  assert.match(unlinkedApproval.text, /taskId/)

  const unknownReq = await call(
    "lift_request_hold",
    { request: "2099-01-01T00-00-00-000Z_r9", operation: "run the migration", answer: "ok" },
    "ses-refuse",
  )
  assert.equal(unknownReq.ok, false)
  assert.match(unknownReq.text, /2099-01-01T00-00-00-000Z_r9/)

  const missingHold = await call(
    "lift_request_hold",
    { request: reqId, operation: "nonexistent op", answer: "ok" },
    "ses-refuse",
  )
  assert.equal(missingHold.ok, false)
  assert.match(missingHold.text, /no matching request hold/i)

  await deps.engine.recordPrompt({ session: "ses-atomic", prompt: "Try atomic lift.", origin: "user" })
  const atomicRefusal = await call(
    "read_request",
    {
      liftHolds: [{ request: reqId, operation: "not a real hold", answer: "go" }],
      requests: [{ title: "Should not be saved", "requested-action": "Do work", "expected-result": "Work done" }],
    },
    "ses-atomic",
  )
  assert.equal(atomicRefusal.ok, false)
  assert.equal((await deps.engine.governingRecord("ses-atomic"))?.requests.length, 0)

  const firstLift = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "Go ahead." },
    "ses-refuse",
  )
  assert.equal(firstLift.ok, true)

  const secondLift = await call(
    "lift_request_hold",
    { request: reqId, operation: "run the migration", answer: "Go ahead again." },
    "ses-refuse",
  )
  assert.equal(secondLift.ok, false)
  assert.match(secondLift.text, /already in state "lifted"/)

  closeLogger()
  const refusalEvents = archiveLines(logDir).filter((line) => line.includes("event=rattorney.input.refused"))
  assert.ok(refusalEvents.length >= 5, `expected >= 5 logged input refusals, got ${refusalEvents.length}`)
})

test("add_request_hold and lift_request_hold are exempt from write gate and read budget (SRQ-RAT-226)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const sessionId = "ses-exempt"

  const contractTool = createSessionContractTool({ engine, store })
  const budgetTool = createReadBudgetTool({ engine, limit: 1 })
  await engine.recordPrompt({ session: sessionId, prompt: "Need hold tools before reading." })

  for (const toolName of ["add_request_hold", "lift_request_hold", "mcp__rattorney__add_request_hold", "mcp__rattorney__lift_request_hold"]) {
    const gateActions = await contractTool.handle({ kind: "tool.before", ide: "opencode", sessionId, tool: toolName })
    assert.deepEqual(gateActions, [], `${toolName} must bypass write gate`)
    const budgetActions = await budgetTool.handle({ kind: "tool.before", ide: "opencode", sessionId, tool: toolName })
    assert.deepEqual(budgetActions, [], `${toolName} must bypass read budget`)
  }
})
