import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  QUOTAPUS_BASE_URL,
  QUOTAPUS_LIMITS_URL,
  buildQuotapusRequestHeaders,
  quotapusLimitsUrl,
  readQuotapusWeeklyShare,
  resolveQuotapusBaseUrl,
} from "../src/core/quotapus-limits.js"
import {
  QUOTAPUS_MODELS_URL,
  quotapusModelsUrl,
  readServedModels,
} from "../src/core/quotapus-models.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

const TEST_TOKEN = "test-quotapus-bearer-token-0123456789"
const EXPLICIT_TOKEN = "explicit-token"
const TEST_MODEL = "minimax-m3.1-flash"

interface AuthQuotapusFixture {
  readonly url: string
  readonly seenAuth: string[]
  setWeeklyShare(share: number): void
  stop(): Promise<void>
}

/** Local HTTP fixture mirroring an authenticated remote quotapus server (SRQ-QTP-018). */
async function startAuthenticatedQuotapus(options: {
  token: string
  models: string[]
  initialWeeklyShare: number
}): Promise<AuthQuotapusFixture> {
  let weeklyShare = options.initialWeeklyShare
  const seenAuth: string[] = []
  const expectedAuth = `Bearer ${options.token}`

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const authHeader = req.headers.authorization ?? ""
    seenAuth.push(authHeader)
    if (authHeader !== expectedAuth) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "unauthorized" } }))
      return
    }
    if (req.url === "/limits") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          subscriptions: [
            {
              id: "minimax",
              label: "MiniMax",
              state: "known",
              windows: [
                { id: "general:5h", model: "general", window: "5h", state: "known", shareLeft: 0.9 },
                { id: "general:week", model: "general", window: "week", state: "known", shareLeft: weeklyShare },
              ],
            },
          ],
        }),
      )
      return
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: options.models.map((id) => ({ id })) }))
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    seenAuth,
    setWeeklyShare(share: number) {
      weeklyShare = share
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test("quotapus URL resolution follows RATTORNEY_QUOTAPUS_URL -> QUOTAPUS_REMOTE_URL -> default", () => {
  assert.equal(resolveQuotapusBaseUrl({}), QUOTAPUS_BASE_URL)
  assert.equal(quotapusLimitsUrl({}), QUOTAPUS_LIMITS_URL)
  assert.equal(quotapusModelsUrl({}), QUOTAPUS_MODELS_URL)

  const remoteEnv = { QUOTAPUS_REMOTE_URL: "http://10.99.99.1:8791///" }
  assert.equal(resolveQuotapusBaseUrl(remoteEnv), "http://10.99.99.1:8791")
  assert.equal(quotapusLimitsUrl(remoteEnv), "http://10.99.99.1:8791/limits")
  assert.equal(quotapusModelsUrl(remoteEnv), "http://10.99.99.1:8791/v1/models")

  const bothEnv = {
    RATTORNEY_QUOTAPUS_URL: "http://127.0.0.1:9999/",
    QUOTAPUS_REMOTE_URL: "http://10.99.99.1:8791",
  }
  assert.equal(resolveQuotapusBaseUrl(bothEnv), "http://127.0.0.1:9999")
  assert.equal(quotapusLimitsUrl(bothEnv), "http://127.0.0.1:9999/limits")
  assert.equal(quotapusModelsUrl(bothEnv), "http://127.0.0.1:9999/v1/models")

  const blankOverride = {
    RATTORNEY_QUOTAPUS_URL: "   ",
    QUOTAPUS_REMOTE_URL: "http://10.99.99.1:8791",
  }
  assert.equal(resolveQuotapusBaseUrl(blankOverride), "http://10.99.99.1:8791")
})

test("quotapus request headers attach Bearer auth only when a non-empty token is configured", () => {
  assert.equal(buildQuotapusRequestHeaders({ env: {} }), undefined)
  assert.equal(buildQuotapusRequestHeaders({ env: { QUOTAPUS_API_TOKEN: "   " } }), undefined)
  assert.deepEqual(
    buildQuotapusRequestHeaders({ env: { QUOTAPUS_API_TOKEN: `  ${TEST_TOKEN}  ` } }),
    { authorization: `Bearer ${TEST_TOKEN}` },
  )
  assert.deepEqual(
    buildQuotapusRequestHeaders({ apiToken: EXPLICIT_TOKEN, env: { QUOTAPUS_API_TOKEN: TEST_TOKEN } }),
    { authorization: `Bearer ${EXPLICIT_TOKEN}` },
  )
  assert.equal(
    buildQuotapusRequestHeaders({ apiToken: "", env: { QUOTAPUS_API_TOKEN: TEST_TOKEN } }),
    undefined,
  )
})

test("quotapus URL and header resolution fall back to XDG quotapus/remote.env without leaking across explicit overrides", async (t) => {
  const fixture = await startAuthenticatedQuotapus({
    token: TEST_TOKEN,
    models: [TEST_MODEL],
    initialWeeklyShare: 0.55,
  })
  t.after(() => fixture.stop())

  const scratch = mkdtempSync(join(tmpdir(), "rattorney-quotapus-remote-env-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  mkdirSync(join(scratch, "quotapus"), { recursive: true })
  writeFileSync(
    join(scratch, "quotapus", "remote.env"),
    `# shared workstation quotapus remote config\nexport QUOTAPUS_REMOTE_URL="${fixture.url}/"\nQUOTAPUS_API_TOKEN=${TEST_TOKEN}\n`,
    "utf8",
  )

  const xdgOnly = { XDG_CONFIG_HOME: scratch }
  assert.equal(resolveQuotapusBaseUrl(xdgOnly), fixture.url)
  assert.deepEqual(buildQuotapusRequestHeaders({ env: xdgOnly }), {
    authorization: `Bearer ${TEST_TOKEN}`,
  })

  // Explicit RATTORNEY_QUOTAPUS_URL or QUOTAPUS_REMOTE_URL overrides remote.env and never sends remote.env's token.
  assert.equal(
    resolveQuotapusBaseUrl({ XDG_CONFIG_HOME: scratch, RATTORNEY_QUOTAPUS_URL: "http://127.0.0.1:9999/" }),
    "http://127.0.0.1:9999",
  )
  assert.equal(
    buildQuotapusRequestHeaders({
      env: { XDG_CONFIG_HOME: scratch, RATTORNEY_QUOTAPUS_URL: "http://127.0.0.1:9999" },
    }),
    undefined,
  )
  assert.equal(
    buildQuotapusRequestHeaders({
      env: { XDG_CONFIG_HOME: scratch, QUOTAPUS_REMOTE_URL: "http://127.0.0.1:9998" },
    }),
    undefined,
  )

  // Explicit empty QUOTAPUS_REMOTE_URL="" opts out of remote.env and returns to loopback default.
  assert.equal(resolveQuotapusBaseUrl({ XDG_CONFIG_HOME: scratch, QUOTAPUS_REMOTE_URL: "" }), QUOTAPUS_BASE_URL)
  assert.equal(
    buildQuotapusRequestHeaders({ env: { XDG_CONFIG_HOME: scratch, QUOTAPUS_REMOTE_URL: "" } }),
    undefined,
  )

  // End-to-end limits and models calls authenticate automatically from remote.env.
  const limits = await readQuotapusWeeklyShare(TEST_MODEL, { env: xdgOnly })
  assert.equal(limits.state, "known")
  assert.equal(limits.shareLeft, 0.55)
  const models = await readServedModels({ env: xdgOnly })
  assert.equal(models.state, "known")
  if (models.state === "known") assert.deepEqual(models.models, [TEST_MODEL])
})

test("TST-RAT-146 & TST-RAT-158: readQuotapusWeeklyShare and readServedModels honor QUOTAPUS_REMOTE_URL and QUOTAPUS_API_TOKEN", async (t) => {
  const fixture = await startAuthenticatedQuotapus({
    token: TEST_TOKEN,
    models: [TEST_MODEL, "MiniMax-M4"],
    initialWeeklyShare: 0.72,
  })
  t.after(() => fixture.stop())

  const authedEnv = {
    QUOTAPUS_REMOTE_URL: fixture.url,
    QUOTAPUS_API_TOKEN: TEST_TOKEN,
  }

  const limitsOk = await readQuotapusWeeklyShare(TEST_MODEL, { env: authedEnv })
  assert.equal(limitsOk.state, "known")
  assert.equal(limitsOk.shareLeft, 0.72)

  const modelsOk = await readServedModels({ env: authedEnv })
  assert.equal(modelsOk.state, "known")
  if (modelsOk.state === "known") {
    assert.deepEqual(modelsOk.models, [TEST_MODEL, "MiniMax-M4"])
  }

  const unauthEnv = { QUOTAPUS_REMOTE_URL: fixture.url }
  const limits401 = await readQuotapusWeeklyShare(TEST_MODEL, { env: unauthEnv })
  assert.equal(limits401.state, "unknown")
  assert.match(limits401.reason ?? "", /401/)

  const models401 = await readServedModels({ env: unauthEnv })
  assert.equal(models401.state, "unknown")
  if (models401.state === "unknown") {
    assert.match(models401.reason, /401/)
  }

  assert.deepEqual(fixture.seenAuth, [
    `Bearer ${TEST_TOKEN}`,
    `Bearer ${TEST_TOKEN}`,
    "",
    "",
  ])
})

test("TST-RAT-146: WorkEngine default shareLeftReader records weekly share and measuredUse against authenticated remote quotapus", async (t) => {
  seedBatchFocusCatalog(t)
  const fixture = await startAuthenticatedQuotapus({
    token: TEST_TOKEN,
    models: [TEST_MODEL],
    initialWeeklyShare: 0.72,
  })
  t.after(() => fixture.stop())

  const prevOverride = process.env.RATTORNEY_QUOTAPUS_URL
  const prevRemote = process.env.QUOTAPUS_REMOTE_URL
  const prevToken = process.env.QUOTAPUS_API_TOKEN
  t.after(() => {
    if (prevOverride === undefined) delete process.env.RATTORNEY_QUOTAPUS_URL
    else process.env.RATTORNEY_QUOTAPUS_URL = prevOverride
    if (prevRemote === undefined) delete process.env.QUOTAPUS_REMOTE_URL
    else process.env.QUOTAPUS_REMOTE_URL = prevRemote
    if (prevToken === undefined) delete process.env.QUOTAPUS_API_TOKEN
    else process.env.QUOTAPUS_API_TOKEN = prevToken
  })

  delete process.env.RATTORNEY_QUOTAPUS_URL
  process.env.QUOTAPUS_REMOTE_URL = fixture.url
  process.env.QUOTAPUS_API_TOKEN = TEST_TOKEN

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({
    title: "Remote authenticated quotapus telemetry",
    project: "demo",
    batch: { model: TEST_MODEL, roomEstimate: 0.05 },
    taskFocus: [{ label: "Implement", profile: "batch-implement" }],
  })
  assert.ok(created.ok && created.value)

  const claimed = await work.claimTask({ taskId: created.value.id, sessionId: "ses_remote_test" })
  assert.ok(claimed.ok && claimed.value)
  assert.equal(claimed.value.batch?.shareLeftAtClaim?.state, "known")
  assert.equal(claimed.value.batch?.shareLeftAtClaim?.shareLeft, 0.72)

  fixture.setWeeklyShare(0.66)
  const stepped = await work.updateFocusStep({
    taskId: created.value.id,
    action: "conclude",
    evidence: "done",
    sessionId: "ses_remote_test",
  })
  assert.ok(stepped.ok)

  const closed = await work.closeTask({ taskId: created.value.id, sessionId: "ses_remote_test" })
  assert.ok(closed.ok && closed.value)
  assert.equal(closed.value.batch?.shareLeftAtClose?.state, "known")
  assert.equal(closed.value.batch?.shareLeftAtClose?.shareLeft, 0.66)
  assert.equal(closed.value.batch?.measuredUse?.state, "known")
  assert.ok(Math.abs((closed.value.batch?.measuredUse?.shareLeft ?? 0) - 0.06) < 1e-9)
})
