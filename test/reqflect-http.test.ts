import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, startRattorneyHttpServer, type RattorneyHttpServer } from "../src/index.js"
import { FAKE_FEEDBACK_LOG_ENV } from "./reqflect-fixture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"

/**
 * Proves TST-RAT-121, TST-RAT-122 — the system requirements whose proof this suite carries.
 */

const SERVICE_TOKEN = "test-service-token"

/** The double of the module of reqflect: the compiled file of the fixture. */
const FAKE_MODULE = join(import.meta.dirname, "reqflect-fixture.js")

/** Start the service on a free port of the loopback interface. */
async function startService(options: { modulePath?: string } = {}): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store: new MemoryStore(),
    token: SERVICE_TOKEN,
    host: "127.0.0.1",
    port: 0,
    ...(options.modulePath ? { reqflectModule: options.modulePath } : {}),
  })
}

/** The rows that the answer of a route names. */
function srqsOf(res: Response): string[] {
  const raw = res.headers.get("x-reqflect-srqs")
  assert.ok(raw, "the answer names the rows that govern the route")
  return parseMarkedJson(raw) as string[]
}

test("the routes of the service answer under the prefix of reqflect", async (t) => {
  const server = await startService({ modulePath: FAKE_MODULE })
  t.after(() => server.close())

  const res = await fetch(`${server.url}/reqflect/health`)

  assert.equal(res.status, 200)
  assert.deepEqual(srqsOf(res), ["SRQ-RAT-003", "SRQ-RAT-134"])
})

test("the prefix changes the path, never the access of the caller", async (t) => {
  const server = await startService({ modulePath: FAKE_MODULE })
  t.after(() => server.close())

  const withoutToken = await fetch(`${server.url}/reqflect/health/store`)
  assert.equal(withoutToken.status, 401, "the protected route refuses a caller without a token")

  const withToken = await fetch(`${server.url}/reqflect/health/store`, {
    headers: { Authorization: `Bearer ${SERVICE_TOKEN}` },
  })
  assert.equal(withToken.status, 200)
})

test("the feedback is handed over to reqflect", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-reqflect-http-"))
  const log = join(dir, "feedback.json")
  process.env[FAKE_FEEDBACK_LOG_ENV] = log
  const server = await startService({ modulePath: FAKE_MODULE })
  t.after(async () => {
    await server.close()
    delete process.env[FAKE_FEEDBACK_LOG_ENV]
    rmSync(dir, { recursive: true, force: true })
  })

  const res = await fetch(`${server.url}/reqflect/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "human-requirement-review", target: "SRQ-RAT-014", status: "accepted" }),
  })

  assert.equal(res.status, 200)
  const recorded = parseMarkedJson(readFileSync(log, "utf8")) as { kind: string; target: string }
  assert.equal(recorded.kind, "human-requirement-review")
  assert.equal(recorded.target, "SRQ-RAT-014")
})

test("the feedback needs the access of the service", async (t) => {
  const server = await startService({ modulePath: FAKE_MODULE })
  t.after(() => server.close())

  const res = await fetch(`${server.url}/reqflect/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "human-requirement-review", target: "SRQ-RAT-014", status: "accepted" }),
  })

  assert.equal(res.status, 401)
})

test("a service without reqflect keeps its routes and names the rows", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-reqflect-http-"))
  // A host that names the module names it: a name that points at nothing means that
  // reqflect is not there (SRQ-RFL-003).
  process.env.RATTORNEY_REQFLECT_MODULE = join(dir, "nothing.js")
  const server = await startService()
  t.after(async () => {
    await server.close()
    delete process.env.RATTORNEY_REQFLECT_MODULE
    rmSync(dir, { recursive: true, force: true })
  })

  const health = await fetch(`${server.url}/reqflect/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(srqsOf(health), ["SRQ-RAT-003", "SRQ-RAT-134"])

  const feedback = await fetch(`${server.url}/reqflect/feedback`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "human-requirement-review", target: "SRQ-RAT-014", status: "accepted" }),
  })
  assert.equal(feedback.status, 404, "the feedback cannot be recorded without reqflect")
})
