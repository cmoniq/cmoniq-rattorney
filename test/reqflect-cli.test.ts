import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, parseMarks, type RattorneyHttpServer, runCli, startRattorneyHttpServer, stripMarkLines } from "../src/index.js"
import { FAKE_ARGS_LOG_ENV, FAKE_FEEDBACK_LOG_ENV } from "./reqflect-fixture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { CLI_SRQ_MAP, ROUTE_SRQ_MAP, srqsForCliCommand, srqsForRoute } from "../src/reqflect-map.js"

// --- reqflect-cli.test.ts ---
{
/**
 * Proves TST-RAT-004 — the system requirements whose proof this suite carries.
 */

const PROJECT_ROOT = join(import.meta.dirname, "..", "..")

/** The double of the program of reqflect: the compiled file of the fixture. */
const FAKE_PROGRAM = join(import.meta.dirname, "reqflect-fixture.js")

/** What the command line wrote on stdout and on stderr, and the code it ended with. */
interface CliAnswer {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run the command line and collect what it wrote.
 *
 * The command line writes with `console.log` and with `process.stdout.write` - both are
 * caught, so that the stdout of a command is the stdout of the command.
 */
async function runCaptured(argv: string[]): Promise<CliAnswer> {
  const stdout: string[] = []
  const stderr: string[] = []
  const log = console.log
  const error = console.error
  const write = process.stdout.write.bind(process.stdout)
  const writeError = process.stderr.write.bind(process.stderr)
  console.log = (...parts: unknown[]) => {
    stdout.push(parts.map(String).join(" "))
  }
  console.error = (...parts: unknown[]) => {
    stderr.push(parts.map(String).join(" "))
  }
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const code = await runCli(argv, new MemoryStore())
    return { code, stdout: stdout.join(""), stderr: stderr.join("") }
  } finally {
    console.log = log
    console.error = error
    process.stdout.write = write
    process.stderr.write = writeError
  }
}

test("the command of reqflect runs the command of rattorney unchanged", async () => {
  const wrapped = await runCaptured(["reqflect", "task", "list"])
  const plain = await runCaptured(["task", "list"])

  assert.equal(wrapped.code, 0)
  // The mark ids are random, so the marks are compared by what they name and the payload is
  // compared without them.
  assert.equal(
    stripMarkLines(wrapped.stdout),
    stripMarkLines(plain.stdout),
    "the stdout of the command is the stdout of the command",
  )
  assert.deepEqual(
    parseMarks(wrapped.stdout).map((mark) => mark.kind),
    parseMarks(plain.stdout).map((mark) => mark.kind),
    "the marks of the command are the marks of the command",
  )
  assert.deepEqual(parseMarkedJson(wrapped.stdout), [], "the stdout is the JSON of the command")
})

test("the rows that govern the command are named on the error output", async () => {
  const answer = await runCaptured(["reqflect", "task", "list"])

  assert.match(answer.stderr, /SRQ-RAT-014/)
  assert.equal(answer.stdout.includes("SRQ-RAT"), false, "the rows do not pollute the stdout")
})

test("the feedback is handed over to reqflect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-reqflect-"))
  const log = join(dir, "args.json")
  process.env.RATTORNEY_REQFLECT_BIN = FAKE_PROGRAM
  process.env[FAKE_ARGS_LOG_ENV] = log
  try {
    const answer = await runCaptured(["reqflect", "feedback", "SRQ-RAT-014", "--kind", "requirement"])
    assert.equal(answer.code, 0)
    const args = parseMarkedJson(readFileSync(log, "utf8")) as string[]
    assert.deepEqual(args, ["feedback", "SRQ-RAT-014", "--kind", "requirement", "--root", process.cwd()])
  } finally {
    delete process.env.RATTORNEY_REQFLECT_BIN
    delete process.env[FAKE_ARGS_LOG_ENV]
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a rattorney without reqflect says that it cannot record the feedback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-reqflect-"))
  process.env.RATTORNEY_REQFLECT_BIN = join(dir, "nothing.js")
  try {
    const answer = await runCaptured(["reqflect", "feedback", "SRQ-RAT-014", "--kind", "requirement"])
    assert.equal(answer.code, 1)
    assert.match(answer.stderr, /reqflect is not installed/)
  } finally {
    delete process.env.RATTORNEY_REQFLECT_BIN
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a command without a row of its own still runs", async () => {
  const answer = await runCaptured(["reqflect", "task", "ready"])

  assert.equal(answer.code, 0)
  assert.match(answer.stderr, /SRQ-RAT-010/)
})
}

// --- reqflect-http.test.ts ---
{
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
}

// --- reqflect-map.test.ts ---
{
/**
 * Proves TST-RAT-004 — the system requirements whose proof this suite carries.
 */

const PROJECT_ROOT = join(import.meta.dirname, "..", "..")

test("the declarations name the rows of rattorney and nothing else", () => {
  const spec = readFileSync(join(PROJECT_ROOT, ".specify", "system-requirements", "rattorney.md"), "utf8")
  const ids = [...Object.values(CLI_SRQ_MAP), ...Object.values(ROUTE_SRQ_MAP)].flat()
  assert.ok(ids.length > 0, "the declarations name rows")
  for (const id of ids) {
    assert.ok(spec.includes(`| ${id} |`), `${id} is a row of the spec of rattorney`)
  }
})

test("the declarations are static: they import nothing", () => {
  const source = readFileSync(join(PROJECT_ROOT, "src", "reqflect-map.ts"), "utf8")
  assert.equal(/^\s*import\s/m.test(source), false, "the declarations import nothing")
  assert.equal(source.includes("reqflect-runtime"), false, "the declarations do not reach the module of reqflect")
})

test("the rows of a command are found by the command itself", () => {
  assert.deepEqual(srqsForCliCommand("task list"), ["SRQ-RAT-014"])
  assert.deepEqual(srqsForCliCommand("task ready"), ["SRQ-RAT-010"])
  assert.deepEqual(srqsForCliCommand("task create"), ["SRQ-RAT-003", "SRQ-RAT-010", "SRQ-RAT-043"])
  assert.deepEqual(srqsForCliCommand("request status"), ["SRQ-RAT-002"])
  assert.deepEqual(srqsForCliCommand("store health"), ["SRQ-RAT-134", "SRQ-RAT-003"])
  assert.deepEqual(srqsForCliCommand("sync"), ["SRQ-RAT-130"])
  assert.deepEqual(srqsForCliCommand("conflict list"), ["SRQ-RAT-131"])
  assert.deepEqual(srqsForCliCommand("nothing"), [])
})

test("the rows of a route are found by the route itself", () => {
  assert.deepEqual(srqsForRoute("/health"), ["SRQ-RAT-003", "SRQ-RAT-134"])
  assert.deepEqual(srqsForRoute("/health/store"), ["SRQ-RAT-003", "SRQ-RAT-134"])
  assert.deepEqual(srqsForRoute("/read/ongoing"), ["SRQ-RAT-003"])
  assert.deepEqual(srqsForRoute("/mcp"), ["SRQ-RAT-004", "SRQ-RAT-003"])
  // The wildcard of a route governs every route below it.
  assert.deepEqual(srqsForRoute("/store/listTasks"), ["SRQ-RAT-003"])
  assert.deepEqual(srqsForRoute("/nothing"), [])
})
}
