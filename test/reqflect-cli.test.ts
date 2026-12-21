import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, parseMarks, runCli, stripMarkLines } from "../src/index.js"
import { FAKE_ARGS_LOG_ENV } from "./reqflect-fixture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"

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
