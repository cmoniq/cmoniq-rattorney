/**
 * Proves canonical session-aware task eligibility parity across list, ready, show, and claim
 * (CLI, MCP, HTTP) and §5 local structured reservation telemetry invariants (t-fbd0d4;
 * SRQ-RAT-208, SRQ-RAT-220).
 */
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import {
  ConflictError,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  readTaskHistory,
  resetReservationTelemetryState,
  startRattorneyHttpServer,
  type Store,
  type Task,
} from "../src/index.js"
import { listReadyTaskRecords } from "../src/core/task-ready.js"
import { openTask } from "../src/core/task-reservation.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { callTool } from "./mcp-tool-caller.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { MINUTE, storeWithTaskWrites } from "./work-helpers.js"

const BASE_TIME = Date.parse("2026-12-30T14:00:00.000Z")
const RESERVATION_END = "2026-12-30T14:05:00.000Z"
const SUPERVISE_TOKEN = "supervise-token-eligibility-01"
const FULL_TOKEN = "full-token-eligibility-01"
const CLEAN_ENV: NodeJS.ProcessEnv = {}

interface SurfaceTaskView {
  readonly id: string
  readonly effectiveStatus?: string
  readonly holdReasons?: readonly string[]
  readonly isReady?: boolean
  readonly reservation?: { readonly sessionId: string; readonly expiresAt: string }
}

interface SurfaceFace {
  list(store: Store, session?: string): Promise<SurfaceTaskView[]>
  ready(store: Store, session?: string): Promise<SurfaceTaskView[]>
  show(store: Store, id: string, session?: string): Promise<SurfaceTaskView>
  claim(store: Store, id: string, session: string): Promise<{ readonly refused: boolean; readonly text: string }>
}

async function withHttpServer<T>(
  store: Store,
  fn: (baseUrl: string) => Promise<T>,
  now: () => Date = () => new Date(),
): Promise<T> {
  const server = await startRattorneyHttpServer({
    store,
    token: FULL_TOKEN,
    superviseToken: SUPERVISE_TOKEN,
    host: "127.0.0.1",
    port: 0,
    now,
  })
  try {
    return await fn(server.url)
  } finally {
    await server.close()
  }
}

async function httpJson(
  url: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<{ readonly status: number; readonly text: string; readonly json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${SUPERVISE_TOKEN}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { status: res.status, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
}

const FACES: Record<string, SurfaceFace> = {
  cli: {
    async list(store, session) {
      const args = ["task", "list", "--project", "demo", ...(session ? ["--session", session] : [])]
      const res = await runCliCapture(args, store)
      assert.equal(res.code, 0, res.err)
      return JSON.parse(res.out) as SurfaceTaskView[]
    },
    async ready(store, session) {
      const args = ["task", "ready", "--project", "demo", ...(session ? ["--session", session] : [])]
      const res = await runCliCapture(args, store)
      assert.equal(res.code, 0, res.err)
      return JSON.parse(res.out) as SurfaceTaskView[]
    },
    async show(store, id, session) {
      const args = ["task", "show", id, ...(session ? ["--session", session] : [])]
      const res = await runCliCapture(args, store)
      assert.equal(res.code, 0, res.err)
      return parseMarkedJson<SurfaceTaskView>(res.out)
    },
    async claim(store, id, session) {
      const res = await runCliCapture(["task", "claim", id, "--session", session], store)
      return { refused: res.code !== 0, text: `${res.out}${res.err}` }
    },
  },
  mcp: {
    async list(store, session) {
      const res = await callTool(store, "list_tasks", { project: "demo", ...(session ? { session } : {}) }, CLEAN_ENV)
      assert.equal(res.refused, false, res.text)
      return JSON.parse(res.text) as SurfaceTaskView[]
    },
    async ready(store, session) {
      const res = await callTool(store, "list_ready_tasks", { project: "demo", ...(session ? { session } : {}) }, CLEAN_ENV)
      assert.equal(res.refused, false, res.text)
      return JSON.parse(res.text) as SurfaceTaskView[]
    },
    async show(store, id, session) {
      const res = await callTool(store, "get_task", { id, ...(session ? { session } : {}) }, CLEAN_ENV)
      assert.equal(res.refused, false, res.text)
      return parseMarkedJson<SurfaceTaskView>(res.text)
    },
    async claim(store, id, session) {
      return await callTool(store, "claim_task", { id, session }, CLEAN_ENV)
    },
  },
  http: {
    async list(store, session) {
      return await withHttpServer(store, async (url) => {
        const qs = session ? `&session=${encodeURIComponent(session)}` : ""
        const res = await httpJson(`${url}/supervise/tasks?project=demo${qs}`, "GET")
        assert.equal(res.status, 200, res.text)
        return (res.json.tasks as SurfaceTaskView[]) ?? []
      })
    },
    async ready(store, session) {
      return await withHttpServer(store, async (url) => {
        const qs = session ? `&session=${encodeURIComponent(session)}` : ""
        const res = await httpJson(`${url}/supervise/tasks?project=demo&ready=1${qs}`, "GET")
        assert.equal(res.status, 200, res.text)
        return (res.json.tasks as SurfaceTaskView[]) ?? []
      })
    },
    async show(store, id, session) {
      return await withHttpServer(store, async (url) => {
        const qs = session ? `?session=${encodeURIComponent(session)}` : ""
        const res = await httpJson(`${url}/supervise/tasks/${encodeURIComponent(id)}${qs}`, "GET")
        assert.equal(res.status, 200, res.text)
        return res.json.task as SurfaceTaskView
      })
    },
    async claim(store, id, session) {
      return await withHttpServer(store, async (url) => {
        const res = await httpJson(`${url}/supervise/tasks/${encodeURIComponent(id)}/claim`, "POST", {
          sessionId: session,
        })
        return { refused: res.status !== 200, text: res.text }
      })
    },
  },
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
  return files.flatMap((file) => readFileSync(file, "utf8").split("\n").filter(Boolean))
}

function withTempArchive(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-res-telemetry-"))
  resetReservationTelemetryState()
  setLogger(createRattorneyLogger({ dir, env: {} }))
  t.after(() => {
    closeLogger()
    resetReservationTelemetryState()
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

async function seedTasks(t: TestContext, specs: readonly { id: string; title: string; body?: string }[]): Promise<{
  store: MemoryStore
  work: WorkEngine
}> {
  t.mock.timers.enable({ apis: ["Date"], now: BASE_TIME - MINUTE })
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  for (const spec of specs) {
    const created = await work.createTask({
      id: spec.id,
      title: spec.title,
      body: spec.body ?? "",
      project: "demo",
    })
    assert.ok(created.ok, created.detail)
  }
  t.mock.timers.setTime(BASE_TIME)
  return { store, work }
}

// ---------------------------------------------------------------------------
// 1. Cross-surface eligibility parity (CLI, MCP, HTTP)
// ---------------------------------------------------------------------------

for (const [surfaceName, face] of Object.entries(FACES)) {
  test(`${surfaceName}: owner sees own reserved task in list/ready/show/claim while rival sees it ineligible`, async (t) => {
    const RESERVED = "task:2026-12-30-reserved"
    const FREE = "task:2026-12-30-free"
    const { store } = await seedTasks(t, [
      { id: RESERVED, title: "Reserved task" },
      { id: FREE, title: "Free task" },
    ])
    await openTask(store, RESERVED, "ses_owner", new Date(BASE_TIME))

    // Owner view: list, ready, show all agree isReady=true
    const ownerList = await face.list(store, "ses_owner")
    const ownerReservedInList = ownerList.find((item) => item.id === RESERVED)
    assert.equal(ownerReservedInList?.effectiveStatus, "open")
    assert.equal(ownerReservedInList?.isReady, true)
    assert.equal(ownerReservedInList?.reservation?.sessionId, "ses_owner")

    const ownerReady = await face.ready(store, "ses_owner")
    assert.deepEqual(ownerReady.map((item) => item.id).sort(), [FREE, RESERVED].sort())

    const ownerShow = await face.show(store, RESERVED, "ses_owner")
    assert.equal(ownerShow.effectiveStatus, "open")
    assert.equal(ownerShow.isReady, true)
    assert.equal(ownerShow.reservation?.sessionId, "ses_owner")

    // Rival view: list, ready, show, claim all agree ineligible
    const rivalList = await face.list(store, "ses_rival")
    const rivalReservedInList = rivalList.find((item) => item.id === RESERVED)
    assert.equal(rivalReservedInList?.effectiveStatus, "open")
    assert.equal(rivalReservedInList?.isReady, false)
    assert.equal(rivalReservedInList?.reservation?.sessionId, "ses_owner")

    const rivalReady = await face.ready(store, "ses_rival")
    assert.deepEqual(rivalReady.map((item) => item.id), [FREE])

    const rivalShow = await face.show(store, RESERVED, "ses_rival")
    assert.equal(rivalShow.effectiveStatus, "open")
    assert.equal(rivalShow.isReady, false)

    const rivalClaim = await face.claim(store, RESERVED, "ses_rival")
    assert.equal(rivalClaim.refused, true, rivalClaim.text)
    assert.match(rivalClaim.text, /reserved for session ses_owner until/)

    // Owner claim succeeds
    const ownerClaim = await face.claim(store, RESERVED, "ses_owner")
    assert.equal(ownerClaim.refused, false, ownerClaim.text)
  })

  test(`${surfaceName}: expired lease yields identical ready/claimable parity for owner and rival`, async (t) => {
    const STALE = "task:2026-12-30-stale"
    const { store, work } = await seedTasks(t, [{ id: STALE, title: "Stale lease task" }])
    const claimed = await work.claimTask({ taskId: STALE, sessionId: "ses_owner", leaseMs: 5 * MINUTE })
    assert.ok(claimed.ok, claimed.detail)

    // While live: ineligible in ready/list/show; rival claim refused
    assert.equal((await face.list(store, "ses_rival")).find((item) => item.id === STALE)?.isReady, false)
    assert.equal((await face.show(store, STALE, "ses_rival")).isReady, false)
    assert.deepEqual(await face.ready(store, "ses_rival"), [])
    assert.equal((await face.claim(store, STALE, "ses_rival")).refused, true)

    // After lease expiry: stale-lease is ready across list, ready, show, and claim
    t.mock.timers.setTime(BASE_TIME + 6 * MINUTE)
    for (const session of ["ses_owner", "ses_rival"] as const) {
      const inList = (await face.list(store, session)).find((item) => item.id === STALE)
      assert.equal(inList?.effectiveStatus, "ongoing")
      assert.deepEqual(inList?.holdReasons, ["stale-lease"])
      assert.equal(inList?.isReady, true)

      const inReady = await face.ready(store, session)
      assert.deepEqual(inReady.map((item) => item.id), [STALE])

      const shown = await face.show(store, STALE, session)
      assert.equal(shown.effectiveStatus, "ongoing")
      assert.deepEqual(shown.holdReasons, ["stale-lease"])
      assert.equal(shown.isReady, true)
    }

    const reclaimed = await face.claim(store, STALE, "ses_rival")
    assert.equal(reclaimed.refused, false, reclaimed.text)
    assert.equal((await store.getTask(STALE))?.value.claim?.sessionId, "ses_rival")
    assert.equal((await store.getTask(STALE))?.value.claim?.attempt, 2)
  })

  test(`${surfaceName}: several claims, explicit opt-out, and no associated task agree across list/ready/show/claim`, async (t) => {
    const C1 = "task:2026-12-30-claim-1"
    const C2 = "task:2026-12-30-claim-2"
    const RES = "task:2026-12-30-self-reserved"
    const FREE = "task:2026-12-30-unassociated-free"
    const { store, work } = await seedTasks(t, [
      { id: C1, title: "First claimed task" },
      { id: C2, title: "Second claimed task" },
      { id: RES, title: "Self-reserved third task" },
      { id: FREE, title: "Unassociated free task" },
    ])
    assert.ok((await work.claimTask({ taskId: C1, sessionId: "ses_multi" })).ok)
    assert.ok((await work.claimTask({ taskId: C2, sessionId: "ses_multi" })).ok)
    await openTask(store, RES, "ses_multi", new Date(BASE_TIME))

    // Several claims: ses_multi sees C1/C2 ongoing & not ready; RES & FREE open & ready
    const multiList = await face.list(store, "ses_multi")
    assert.equal(multiList.find((item) => item.id === C1)?.isReady, false)
    assert.equal(multiList.find((item) => item.id === C2)?.isReady, false)
    assert.equal(multiList.find((item) => item.id === RES)?.isReady, true)
    assert.equal(multiList.find((item) => item.id === FREE)?.isReady, true)
    assert.deepEqual((await face.ready(store, "ses_multi")).map((item) => item.id).sort(), [RES, FREE].sort())
    assert.equal((await face.show(store, RES, "ses_multi")).isReady, true)

    // Explicit opt-out of session (anonymous query): sees FREE ready, RES excluded & not ready, show does not reserve FREE
    const anonList = await face.list(store, undefined)
    assert.equal(anonList.find((item) => item.id === RES)?.isReady, false)
    assert.equal(anonList.find((item) => item.id === FREE)?.isReady, true)
    assert.deepEqual((await face.ready(store, undefined)).map((item) => item.id), [FREE])
    assert.equal((await face.show(store, RES, undefined)).isReady, false)
    assert.equal((await face.show(store, FREE, undefined)).reservation, undefined)
    assert.equal((await store.getTask(FREE))?.value.reservation, undefined)

    // No associated task (ses_fresh holds 0 claims and 0 reservations):
    // FREE is ready & claimable, RES is not ready & claim refused
    const freshList = await face.list(store, "ses_fresh")
    assert.equal(freshList.find((item) => item.id === RES)?.isReady, false)
    assert.equal(freshList.find((item) => item.id === FREE)?.isReady, true)
    assert.deepEqual((await face.ready(store, "ses_fresh")).map((item) => item.id), [FREE])
    assert.equal((await face.show(store, RES, "ses_fresh")).isReady, false)
    assert.equal((await face.claim(store, RES, "ses_fresh")).refused, true)
    assert.equal((await face.claim(store, FREE, "ses_fresh")).refused, false)
  })
}

test("several claims, explicit taskId: null opt-out, and no associated task preserve non-guessing request linking", async (t) => {
  const C1 = "task:2026-12-30-link-1"
  const C2 = "task:2026-12-30-link-2"
  const { store, work } = await seedTasks(t, [
    { id: C1, title: "Link task 1" },
    { id: C2, title: "Link task 2" },
  ])
  const engine = new RequestContractEngine(store, work)

  // Several claims: ambiguous association stays unresolved (never guesses first claim)
  assert.ok((await work.claimTask({ taskId: C1, sessionId: "ses_multi" })).ok)
  assert.ok((await work.claimTask({ taskId: C2, sessionId: "ses_multi" })).ok)
  await engine.recordPrompt({ session: "ses_multi", prompt: "Do work" })
  const multiRead = await callTool(
    store,
    "read_request",
    {
      session: "ses_multi",
      requests: [{ "requested-action": "Inspect", "expected-result": "Inspected" }],
    },
    CLEAN_ENV,
  )
  assert.equal(multiRead.refused, false, multiRead.text)
  const multiMsg = (await store.listAllMessages()).find((m) => m.session === "ses_multi")
  assert.equal(multiMsg?.requests[0]?.reading?.taskId, undefined)

  // Explicit opt-out (taskId: null) on a single claimed task links nothing and claims nothing
  await work.releaseTask({ taskId: C2, sessionId: "ses_multi" })
  await engine.recordPrompt({ session: "ses_optout", prompt: "Side question" })
  assert.ok((await work.claimTask({ taskId: C2, sessionId: "ses_optout" })).ok)
  const optOutRead = await callTool(
    store,
    "read_request",
    {
      session: "ses_optout",
      requests: [{ taskId: null, "requested-action": "Answer", "expected-result": "Answered" }],
    },
    CLEAN_ENV,
  )
  assert.equal(optOutRead.refused, false, optOutRead.text)
  const optOutMsg = (await store.listAllMessages()).find((m) => m.session === "ses_optout")
  assert.equal(optOutMsg?.requests[0]?.reading?.taskId, undefined)

  // No associated task: links nothing and claims nothing
  await engine.recordPrompt({ session: "ses_none", prompt: "Plain check" })
  const noneRead = await callTool(
    store,
    "read_request",
    {
      session: "ses_none",
      requests: [{ "requested-action": "Check", "expected-result": "Checked" }],
    },
    CLEAN_ENV,
  )
  assert.equal(noneRead.refused, false, noneRead.text)
  const noneMsg = (await store.listAllMessages()).find((m) => m.session === "ses_none")
  assert.equal(noneMsg?.requests[0]?.reading?.taskId, undefined)
})

test("claim always re-checks live store facts even after a preview said ready", async (t) => {
  const TARGET = "task:2026-12-30-live-recheck"
  const { store, work } = await seedTasks(t, [{ id: TARGET, title: "Live recheck task" }])

  // Preview says ready for ses_a
  const preview = await listReadyTaskRecords(store, { project: "demo", sessionId: "ses_a" })
  assert.deepEqual(preview.map((item) => item.id), [TARGET])

  // Before ses_a claims, ses_b reserves it in the live store
  await openTask(store, TARGET, "ses_b", new Date(BASE_TIME))
  const refusedReservation = await work.claimTask({ taskId: TARGET, sessionId: "ses_a" })
  assert.equal(refusedReservation.ok, false)
  assert.equal(refusedReservation.reason, "leased")

  // After reservation expires, a veto lands before ses_a claims
  t.mock.timers.setTime(Date.parse(RESERVATION_END))
  assert.ok((await work.recordVeto({ taskId: TARGET, reason: "Hold for review" })).ok)
  const refusedVeto = await work.claimTask({ taskId: TARGET, sessionId: "ses_a" })
  assert.equal(refusedVeto.ok, false)
  assert.equal(refusedVeto.reason, "vetoed")
})

// ---------------------------------------------------------------------------
// 2. §5 Structured local reservation telemetry
// ---------------------------------------------------------------------------

test("ready-list omission emits one structured event per rival query across CLI/MCP/HTTP and zero for holder", async (t) => {
  const dir = withTempArchive(t)
  const R1 = "task:2026-12-30-res-1"
  const R2 = "task:2026-12-30-res-2"
  const FREE = "task:2026-12-30-free-1"
  const { store } = await seedTasks(t, [
    { id: R1, title: "SECRET_TITLE_SHOULD_NEVER_LOG", body: "SECRET_BODY_TOKEN=sk-secret-123" },
    { id: R2, title: "ANOTHER_SECRET_TITLE", body: "PRIVATE_NOTE_CONTENT" },
    { id: FREE, title: "Free task" },
  ])
  await openTask(store, R1, "ses_holder", new Date(BASE_TIME))
  await openTask(store, R2, "ses_holder", new Date(BASE_TIME))

  // Holder queries ready list -> sees both reserved tasks, emits 0 omission events
  const holderReady = await callTool(store, "list_ready_tasks", { project: "demo", session: "ses_holder" }, CLEAN_ENV)
  assert.equal(holderReady.refused, false)
  assert.equal((JSON.parse(holderReady.text) as Task[]).length, 3)

  // Rival queries via CLI -> 1 event covering both omitted tasks, stderr remains clean
  const cliRes = await runCliCapture(["task", "ready", "--project", "demo", "--session", "ses_rival_cli"], store)
  assert.equal(cliRes.code, 0, cliRes.err)
  assert.equal(cliRes.err, "", "archive-only reservation telemetry must not pollute CLI stderr")
  assert.deepEqual((JSON.parse(cliRes.out) as Task[]).map((item) => item.id), [FREE])

  // Rival queries via MCP -> 1 event
  const mcpRes = await callTool(store, "list_ready_tasks", { project: "demo", session: "ses_rival_mcp" }, CLEAN_ENV)
  assert.equal(mcpRes.refused, false)
  assert.deepEqual((JSON.parse(mcpRes.text) as Task[]).map((item) => item.id), [FREE])

  // Anonymous worker queries via HTTP -> 1 event
  await withHttpServer(store, async (url) => {
    const res = await httpJson(`${url}/supervise/tasks?project=demo&ready=1`, "GET")
    assert.equal(res.status, 200, res.text)
    assert.deepEqual(((res.json.tasks as Task[]) ?? []).map((item) => item.id), [FREE])
  })

  closeLogger()
  const lines = archiveLines(dir)
  const omissionLines = lines.filter((line) => line.includes("event=rattorney.reservation.ready_omitted"))
  assert.equal(omissionLines.length, 3, `expected 1 event per rival query, got:\n${omissionLines.join("\n")}`)

  const cliLine = omissionLines.find((line) => line.includes("origin=cli"))
  const mcpLine = omissionLines.find((line) => line.includes("origin=mcp"))
  const httpLine = omissionLines.find((line) => line.includes("origin=http"))
  assert.ok(cliLine && mcpLine && httpLine, `expected cli/mcp/http origins:\n${omissionLines.join("\n")}`)

  assert.match(cliLine, /caller_session_id=ses_rival_cli/)
  assert.match(cliLine, /omitted_count=2/)
  assert.match(cliLine, /returned_count=1/)
  assert.match(cliLine, /outcome=omitted/)
  assert.match(cliLine, /reason=reserved_by_other_session/)
  assert.match(cliLine, /tool_version=/)
  assert.match(cliLine, /observed_at=2026-12-30T14:00:00\.000Z/)
  assert.match(cliLine, /event_id=res-omit:/)
  assert.match(httpLine, /caller_session_id=anonymous/)

  // §5 privacy + non-mutating invariants
  for (const line of omissionLines) {
    assert.ok(!line.includes("SECRET_TITLE_SHOULD_NEVER_LOG"), line)
    assert.ok(!line.includes("SECRET_BODY_TOKEN"), line)
    assert.ok(!line.includes("sk-secret-123"), line)
    assert.ok(!line.includes("PRIVATE_NOTE_CONTENT"), line)
    assert.ok(!line.includes("attempt="), "rival encounter must never attribute to holder attempt")
  }
  assert.equal((await readTaskHistory(store, R1))?.versions.length, 0)
  assert.equal((await readTaskHistory(store, R2))?.versions.length, 0)
})

test("ready-list omission does not count a reserved task that is also excluded by another hold", async (t) => {
  const dir = withTempArchive(t)
  const T1 = "task:2026-12-30-conflicted-reserved"
  const T2 = "task:2026-12-30-ongoing-conflict"
  const { store, work } = await seedTasks(t, [
    { id: T1, title: "Reserved and conflicted" },
    { id: T2, title: "Ongoing conflict" },
  ])
  assert.ok((await work.updateTask(T1, { conflictsWith: [T2] })).ok)
  await openTask(store, T1, "ses_holder", new Date(BASE_TIME))
  assert.ok((await work.claimTask({ taskId: T2, sessionId: "ses_other" })).ok)

  const ready = await listReadyTaskRecords(store, { project: "demo", sessionId: "ses_rival", origin: "cli" })
  assert.deepEqual(ready, [])

  closeLogger()
  const omissionLines = archiveLines(dir).filter((line) => line.includes("event=rattorney.reservation.ready_omitted"))
  assert.equal(omissionLines.length, 0, "task already held by conflicting-task must not log reservation omission")
})

test("ended-reservation disposition logs claimed_by_holder (uncontested and after rival), expired_unused, and met_by_other with deduplication", async (t) => {
  const dir = withTempArchive(t)
  const UNCONTESTED = "task:2026-12-30-uncontested"
  const PROTECTED = "task:2026-12-30-protected"
  const UNUSED = "task:2026-12-30-unused"
  const DELAYED_BY_READY = "task:2026-12-30-delayed-ready"
  const DELAYED_BY_CLAIM = "task:2026-12-30-delayed-claim"
  const { store, work } = await seedTasks(t, [
    { id: UNCONTESTED, title: "Uncontested" },
    { id: PROTECTED, title: "Protected continuity" },
    { id: UNUSED, title: "Expired unused" },
    { id: DELAYED_BY_READY, title: "Expired after ready omission" },
    { id: DELAYED_BY_CLAIM, title: "Expired after refused claim" },
  ])

  for (const id of [UNCONTESTED, PROTECTED, UNUSED, DELAYED_BY_READY, DELAYED_BY_CLAIM]) {
    await openTask(store, id, "ses_holder", new Date(BASE_TIME))
  }

  // 1. Uncontested holder claim
  assert.ok((await work.claimTask({ taskId: UNCONTESTED, sessionId: "ses_holder", origin: "mcp" })).ok)

  // 2. Rival meets PROTECTED via ready list AND refused claim, then holder claims -> claimed_by_holder with met_by_other=true
  await listReadyTaskRecords(store, { project: "demo", sessionId: "ses_rival", origin: "http" })
  const refusedProtected = await work.claimTask({ taskId: PROTECTED, sessionId: "ses_rival", origin: "cli" })
  assert.equal(refusedProtected.ok, false)
  assert.ok((await work.claimTask({ taskId: PROTECTED, sessionId: "ses_holder", origin: "cli" })).ok)

  // 3. Rival meets DELAYED_BY_CLAIM via refused claim; DELAYED_BY_READY was already met by rival ready list above
  const refusedDelayed = await work.claimTask({ taskId: DELAYED_BY_CLAIM, sessionId: "ses_rival", origin: "http" })
  assert.equal(refusedDelayed.ok, false)

  // Create a brand new reservation for UNUSED after the rival ready query so UNUSED has zero rival encounters
  t.mock.timers.setTime(BASE_TIME + MINUTE)
  const FRESH_UNUSED = "task:2026-12-30-fresh-unused"
  assert.ok((await work.createTask({ id: FRESH_UNUSED, title: "Fresh unused", project: "demo" })).ok)
  await openTask(store, FRESH_UNUSED, "ses_holder_2", new Date(BASE_TIME + MINUTE))

  // Advance past all expiries
  t.mock.timers.setTime(BASE_TIME + 10 * MINUTE)

  // Observe expired reservations across multiple repeated reads/lists/claims -> each emits AT MOST ONCE
  await listReadyTaskRecords(store, { project: "demo", sessionId: "ses_observer", origin: "mcp" })
  await listReadyTaskRecords(store, { project: "demo", sessionId: "ses_observer", origin: "mcp" })
  await openTask(store, FRESH_UNUSED, undefined, new Date(BASE_TIME + 10 * MINUTE), "cli")
  await openTask(store, DELAYED_BY_READY, undefined, new Date(BASE_TIME + 10 * MINUTE), "cli")
  await work.claimTask({ taskId: DELAYED_BY_CLAIM, sessionId: "ses_rival", origin: "http" })

  closeLogger()
  const endedLines = archiveLines(dir).filter((line) => line.includes("event=rattorney.reservation.ended"))

  const byTask = (id: string) => endedLines.filter((line) => line.includes(`task_id=${id}`))
  assert.equal(byTask(UNCONTESTED).length, 1)
  assert.match(byTask(UNCONTESTED)[0]!, /outcome=claimed_by_holder/)
  assert.match(byTask(UNCONTESTED)[0]!, /reason=holder_claimed\b/)
  assert.match(byTask(UNCONTESTED)[0]!, /met_by_other=false/)
  assert.match(byTask(UNCONTESTED)[0]!, /origin=mcp/)

  assert.equal(byTask(PROTECTED).length, 1)
  assert.match(byTask(PROTECTED)[0]!, /outcome=claimed_by_holder/)
  assert.match(byTask(PROTECTED)[0]!, /reason=holder_claimed_after_rival/)
  assert.match(byTask(PROTECTED)[0]!, /met_by_other=true/)
  assert.match(byTask(PROTECTED)[0]!, /rival_ready_omissions=1/)
  assert.match(byTask(PROTECTED)[0]!, /rival_refused_claims=1/)

  assert.equal(byTask(FRESH_UNUSED).length, 1, "expired reservation must be deduplicated across repeated reads")
  assert.match(byTask(FRESH_UNUSED)[0]!, /outcome=expired_unused/)
  assert.match(byTask(FRESH_UNUSED)[0]!, /reason=expired_unused/)
  assert.match(byTask(FRESH_UNUSED)[0]!, /met_by_other=false/)

  assert.equal(byTask(DELAYED_BY_READY).length, 1)
  assert.match(byTask(DELAYED_BY_READY)[0]!, /outcome=met_by_other/)
  assert.match(byTask(DELAYED_BY_READY)[0]!, /reason=expired_after_rival_encounter/)
  assert.match(byTask(DELAYED_BY_READY)[0]!, /rival_ready_omissions=1/)

  assert.equal(byTask(DELAYED_BY_CLAIM).length, 1)
  assert.match(byTask(DELAYED_BY_CLAIM)[0]!, /outcome=met_by_other/)
  assert.match(byTask(DELAYED_BY_CLAIM)[0]!, /rival_refused_claims=1/)

  // Task history stayed completely untouched for expired-observed tasks
  assert.equal((await readTaskHistory(store, FRESH_UNUSED))?.versions.length, 0)
  assert.equal((await readTaskHistory(store, DELAYED_BY_READY))?.versions.length, 0)
})

test("failed claim write does not emit claimed_by_holder, and a throwing logger never blocks operations (§5)", async (t) => {
  const dir = withTempArchive(t)
  const T = "task:2026-12-30-nonblocking"
  const { store } = await seedTasks(t, [{ id: T, title: "Non-blocking telemetry" }])
  await openTask(store, T, "ses_holder", new Date(BASE_TIME))

  // Failed claim writes (conflict race and store error) must not emit claimed_by_holder
  const conflictedStore = storeWithTaskWrites(store, () => Promise.reject(new ConflictError("raced")))
  const conflictedClaim = await new WorkEngine(conflictedStore).claimTask({ taskId: T, sessionId: "ses_holder" })
  assert.equal(conflictedClaim.ok, false)

  const failingStore = storeWithTaskWrites(store, () => Promise.reject(new Error("disk full")))
  await assert.rejects(
    () => new WorkEngine(failingStore).claimTask({ taskId: T, sessionId: "ses_holder" }),
    /disk full/,
  )

  closeLogger()
  assert.equal(
    archiveLines(dir).filter((line) => line.includes("event=rattorney.reservation.ended")).length,
    0,
    "failed claim write must not record claimed_by_holder",
  )

  // Throwing logger must never delay, veto, or break ready/open/claim
  const brokenLogger = {
    info() {
      throw new Error("logger sink crashed")
    },
    warn() {
      throw new Error("logger sink crashed")
    },
    error() {
      throw new Error("logger sink crashed")
    },
    close() {},
  }
  setLogger(brokenLogger as never)

  const rivalReady = await listReadyTaskRecords(store, { project: "demo", sessionId: "ses_rival" })
  assert.deepEqual(rivalReady, [])

  const holderClaim = await new WorkEngine(store).claimTask({ taskId: T, sessionId: "ses_holder" })
  assert.equal(holderClaim.ok, true, holderClaim.detail)
})
