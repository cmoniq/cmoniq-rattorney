/**
 * The archive of a run: the event of a failure and the cause behind it, and the outcome
 * line of every call.
 *
 * The refusal on the error output is read by a human; the archive is read by the next
 * session that has to know why the run stopped. The test proves that a failure lands in
 * the archive with its event and its cause - once in an archive of its own, once in the
 * archive of a real run of the command line.
 *
 * The outcome line (SRQ-RAT-147) tells the reader what a call did: the command or the
 * tool, the interface it came through, the ids of the records it wrote, the code it ended
 * with and how long it took.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  MemoryStore,
  RequestContractEngine,
  StoreUnavailableError,
  WorkEngine,
  handleRattorneyMcpRequest,
  runCli,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { CALL_FIELDS } from "../src/logging/outcome-line.js"
import { captureStreams } from "./cli-capture.js"
import { reportPluginNotice } from "../src/adapters/plugin-notice.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const CLI_ENTRY = join(PACKAGE_ROOT, "dist", "src", "cli", "main.js")
const REQUIREMENTS = join(PACKAGE_ROOT, ".specify", "system-requirements", "rattorney.md")

/** The lines of the archive files of a folder, the summary of the run left aside. */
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

/** The line of the archive that carries the given level. */
function errorLine(dir: string): string {
  const line = archiveLines(dir).find((entry) => entry.includes("| ERROR"))
  assert.ok(line, `the archive of ${dir} holds no ERROR line`)
  return line
}

/** The lines of the archive that carry the outcome line of a call. */
function callLines(dir: string): string[] {
  return archiveLines(dir).filter((entry) => entry.includes("event=rattorney.call."))
}

/** The field names that a row names in backticks, in their order. */
function fieldsOfRow(page: string, id: string): string[] {
  const row = page.split("\n").find((line) => line.startsWith(`| ${id} |`))
  assert.ok(row, `the page ${REQUIREMENTS} has no row ${id}`)
  const requirement = row.split(" | ")[1] ?? ""
  return [...requirement.matchAll(/`([a-z_]+)`/g)].map((match) => match[1])
}

test("a failure lands in the archive with its event and its cause", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-archive-"))
  const capture = captureStreams()
  try {
    // The archive of the test is its own: the archive of the machine is never written by a test.
    setLogger(createRattorneyLogger({ dir, env: {} }))

    class DeadStore extends MemoryStore {
      override async init(): Promise<void> {
        throw new StoreUnavailableError(
          "CouchDB at http://127.0.0.1:5984 did not answer",
          new Error("connect ECONNREFUSED 127.0.0.1:5984"),
        )
      }
    }

    const code = await runCli(["store", "init"], new DeadStore())
    assert.equal(code, 1)
    closeLogger()

    const line = errorLine(dir)
    assert.match(line, /event=rattorney\.store\.refused/)
    assert.match(line, /err\.cause=.*ECONNREFUSED/)
    // The caller column names the command that refused, never the helper that wrote the line.
    const caller = line.split(" | ")[2] ?? ""
    assert.doesNotMatch(caller, /^output:/, `the caller column names the helper: ${caller}`)
    // The refusal itself is on the error output, word for word.
    assert.match(capture.stderr.join(""), /ERROR: initializing the store did not happen\./)
    assert.match(capture.stderr.join(""), /CouchDB at/)
  } finally {
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a real failed run leaves its failure in its archive", () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-run-"))
  try {
    const run = spawnSync(process.execPath, [CLI_ENTRY, "store", "init"], {
      encoding: "utf8",
      env: {
        ...process.env,
        // The run writes its archive into the folder of the test, and it talks to a port
        // that nothing listens on - the failure of a real run has a real cause.
        CMON_LOG_DIR: dir,
        // The backend and the address are named here, because the configuration of the
        // machine points at a store that answers.
        RATTORNEY_STORE_BACKEND: "couchdb",
        RATTORNEY_COUCHDB_URL: "http://127.0.0.1:45999",
        RATTORNEY_STORE_TIMEOUT_MS: "2000",
      },
    })
    assert.notEqual(run.status, 0, `the run was expected to fail: ${run.stdout}${run.stderr}`)

    const line = errorLine(dir)
    assert.match(line, /event=rattorney\.store\.refused/)
    assert.match(line, /err\.cause=/)
    assert.match(run.stderr, /ERROR: initializing the store did not happen\./)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a notice of the plugin names the code that warned, not the helpers that wrote it", () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-notice-"))
  const capture = captureStreams()
  try {
    setLogger(createRattorneyLogger({ dir, env: {} }))
    reportPluginNotice("[rattorney] the plugin noticed something")
    closeLogger()

    const archives = readdirSync(join(dir, "_clog")).filter((name) => name.endsWith(".log") && !name.endsWith("_csummary.log"))
    const line = readFileSync(join(dir, "_clog", archives[0] ?? ""), "utf8").split("\n").find((l) => l.includes("the plugin noticed"))
    assert.ok(line, "the notice is in the archive")
    const caller = line.split(" | ")[2] ?? ""
    assert.match(caller, /^logging\.test:/, `the caller column names a helper: ${caller}`)
  } finally {
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a command of the command line writes one outcome line with the fields of the call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-call-"))
  const capture = captureStreams()
  try {
    setLogger(createRattorneyLogger({ dir, env: {} }))

    const code = await runCli(
      ["request", "prompt", "--session", "ses_call", "--text", "Explain foo"],
      new MemoryStore(),
    )
    assert.equal(code, 0)
    closeLogger()

    const lines = callLines(dir)
    assert.equal(lines.length, 1, `the archive holds ${lines.length} outcome lines`)
    const line = lines[0] ?? ""
    assert.match(line, /event=rattorney\.call\.answered/)
    assert.match(line, /command="request prompt"/)
    assert.match(line, /interface=cli/)
    // The record the call wrote is named, so a reader can find it in the store.
    assert.match(line, /records=\["msg:[^"]+"\]/)
    assert.match(line, /exit_code=0/)
    assert.match(line, /duration_ms=\d+/)
    // Every field of the line is given: a field that is `missing` warns the reader about
    // something the call cannot fix.
    assert.doesNotMatch(line, /=missing/)
  } finally {
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a refused command writes the outcome line with the code it ended with", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-refused-"))
  const capture = captureStreams()
  try {
    setLogger(createRattorneyLogger({ dir, env: {} }))

    class DeadStore extends MemoryStore {
      override async init(): Promise<void> {
        throw new StoreUnavailableError(
          "CouchDB at http://127.0.0.1:5984 did not answer",
          new Error("connect ECONNREFUSED 127.0.0.1:5984"),
        )
      }
    }

    const code = await runCli(["store", "init"], new DeadStore())
    assert.equal(code, 1)
    closeLogger()

    const lines = callLines(dir)
    assert.equal(lines.length, 1, `the archive holds ${lines.length} outcome lines`)
    const line = lines[0] ?? ""
    assert.match(line, /event=rattorney\.call\.refused/)
    assert.match(line, /command="store init"/)
    assert.match(line, /interface=cli/)
    assert.match(line, /records=\[\]/)
    assert.match(line, /exit_code=1/)
    assert.match(line, /duration_ms=\d+/)
  } finally {
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a tool call of the MCP server writes one outcome line with the records it wrote", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-mcp-call-"))
  const capture = captureStreams()
  try {
    setLogger(createRattorneyLogger({ dir, env: {} }))

    const store = new MemoryStore()
    const deps: RattorneyMcpDeps = {
      engine: new RequestContractEngine(store),
      store,
      work: new WorkEngine(store),
      defaultSession: "ses_mcp_call",
      warn: () => {},
    }
    const response = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "read_request",
          arguments: {
            prompt: "Explain foo",
            requests: [
              {
                title: "Explain foo",
                "requested-action": "Write the answer",
                "expected-result": "The answer is on record",
              },
            ],
          },
        },
      },
      deps,
    )
    assert.equal(response?.error, undefined)
    closeLogger()

    const lines = callLines(dir)
    assert.equal(lines.length, 1, `the archive holds ${lines.length} outcome lines`)
    const line = lines[0] ?? ""
    assert.match(line, /event=rattorney\.call\.answered/)
    assert.match(line, /command=read_request/)
    assert.match(line, /interface=mcp/)
    assert.match(line, /records=\["msg:[^"]+"\]/)
    assert.match(line, /exit_code=0/)
    assert.match(line, /duration_ms=\d+/)
  } finally {
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("worktree clean --fail-on-attention exits 1 as answered (not refused) while invalid flags stay refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-wt-outcome-"))
  const repo = join(dir, "repo")
  const logDir = join(dir, "logs")
  const capture = captureStreams()
  const before = process.cwd()
  try {
    mkdirSync(repo, { recursive: true })
    const git = (args: string[], cwd = repo): void => {
      const res = spawnSync("git", args, { cwd, encoding: "utf8" })
      assert.equal(res.status, 0, res.stderr)
    }
    git(["init", "-q", "-b", "main"])
    git(["config", "user.email", "test@localhost"])
    git(["config", "user.name", "Test"])
    writeFileSync(join(repo, "README.md"), "hello\n")
    git(["add", "README.md"])
    git(["commit", "-q", "-m", "init"])
    const dirtyWt = join(repo, ".worktrees", "dirty-probe")
    mkdirSync(join(repo, ".worktrees"), { recursive: true })
    git(["worktree", "add", "-q", "-b", "session/dirty-probe", dirtyWt])
    writeFileSync(join(dirtyWt, "draft.txt"), "unsaved\n")

    process.chdir(repo)
    setLogger(createRattorneyLogger({ dir: logDir, env: {} }))
    const probeCode = await runCli(
      ["worktree", "clean", "--attention-age", "0", "--fail-on-attention", "--json"],
      new MemoryStore(),
    )
    assert.equal(probeCode, 1)
    closeLogger()

    const probeLines = callLines(logDir)
    assert.equal(probeLines.length, 1)
    assert.match(probeLines[0] ?? "", /\| INFO\s+\|/)
    assert.match(probeLines[0] ?? "", /event=rattorney\.call\.answered/)
    assert.match(probeLines[0] ?? "", /command="worktree clean"/)
    assert.match(probeLines[0] ?? "", /exit_code=1/)
    assert.ok(
      !archiveLines(logDir).some((line) => line.includes("| ERROR")),
      `worktree clean --fail-on-attention must not emit ERROR lines:\n${archiveLines(logDir).join("\n")}`,
    )

    const badLogDir = join(dir, "logs-bad")
    setLogger(createRattorneyLogger({ dir: badLogDir, env: {} }))
    const badCode = await runCli(["worktree", "clean", "--attention-age", "bad"], new MemoryStore())
    assert.equal(badCode, 2)
    closeLogger()

    const badLines = callLines(badLogDir)
    assert.equal(badLines.length, 1)
    assert.match(badLines[0] ?? "", /\| ERROR\s+\|/)
    assert.match(badLines[0] ?? "", /event=rattorney\.call\.refused/)
    assert.match(badLines[0] ?? "", /exit_code=2/)
  } finally {
    process.chdir(before)
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("TST-RAT-147: the outcome line of a call names exactly the fields of the row", () => {
  const named = fieldsOfRow(readFileSync(REQUIREMENTS, "utf8"), "SRQ-RAT-147")
  // The library measures the duration itself; the code does not name it.
  assert.deepEqual([...CALL_FIELDS, "duration_ms"].sort(), [...named].sort())
})

test("worktree clean and focus refusals emit structured event= fields instead of bare messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-events-"))
  const repo = join(dir, "repo")
  const logDir = join(dir, "logs")
  const capture = captureStreams()
  const before = process.cwd()
  try {
    mkdirSync(repo, { recursive: true })
    const git = (args: string[], cwd = repo): void => {
      const res = spawnSync("git", args, { cwd, encoding: "utf8" })
      assert.equal(res.status, 0, res.stderr)
    }
    git(["init", "-q", "-b", "main"])
    git(["config", "user.email", "test@localhost"])
    git(["config", "user.name", "Test"])
    writeFileSync(join(repo, "README.md"), "hello\n")
    git(["add", "README.md"])
    git(["commit", "-q", "-m", "init"])

    process.chdir(repo)
    setLogger(createRattorneyLogger({ dir: logDir, env: {} }))
    const code = await runCli(["worktree", "clean", "--json"], new MemoryStore())
    assert.equal(code, 0)

    const store = new MemoryStore()
    const deps: RattorneyMcpDeps = {
      engine: new RequestContractEngine(store),
      store,
      work: new WorkEngine(store),
      defaultSession: "ses_focus_ev",
      env: {},
      warn: () => {},
    }
    await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "focus_work", arguments: { profile: "nonexistent-profile" } },
      },
      deps,
    )
    closeLogger()

    const lines = archiveLines(logDir)
    assert.ok(
      lines.some((l) => l.includes("event=rattorney.worktree.cleaned")),
      `expected event=rattorney.worktree.cleaned in archive:\n${lines.join("\n")}`,
    )
    assert.ok(
      lines.some((l) => l.includes("event=rattorney.focus.refused")),
      `expected event=rattorney.focus.refused in archive:\n${lines.join("\n")}`,
    )
  } finally {
    process.chdir(before)
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("refused MCP tool calls return isError=true and log rattorney.call.refused with non-zero exit_code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-mcp-refused-"))
  const capture = captureStreams()
  try {
    setLogger(createRattorneyLogger({ dir, env: {} }))
    const store = new MemoryStore()
    const deps: RattorneyMcpDeps = {
      engine: new RequestContractEngine(store),
      store,
      work: new WorkEngine(store),
      defaultSession: "ses_mcp_ref",
      warn: () => {},
    }

    const res = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "read_request",
          arguments: {
            prompt: "Do something",
            requests: [{ title: "x".repeat(80), "requested-action": "Do", "expected-result": "Done" }],
          },
        },
      },
      deps,
    )
    assert.equal(res?.error, undefined)
    assert.equal((res?.result as { isError?: boolean })?.isError, true)
    closeLogger()

    const lines = callLines(dir)
    assert.equal(lines.length, 1)
    assert.match(lines[0] ?? "", /event=rattorney\.call\.refused/)
    assert.match(lines[0] ?? "", /command=read_request/)
    assert.match(lines[0] ?? "", /interface=mcp/)
    assert.match(lines[0] ?? "", /exit_code=1/)
  } finally {
    capture.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("MCP task tools reject missing or blank id without querying the store or emitting board-unreachable warnings", async () => {
  const warnings: string[] = []
  let storeCalls = 0
  class GuardedStore extends MemoryStore {
    override async getTask(id: string): Promise<never> {
      storeCalls += 1
      throw new StoreUnavailableError(`The remote server http://127.0.0.1:8787 is unreachable and the offline cache holds no tasks document ${id}.`)
    }
  }
  const store = new GuardedStore()
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_empty_id",
    warn: (msg) => warnings.push(msg),
  }

  for (const [name, args] of [
    ["get_task", {}],
    ["get_task", { id: "   " }],
    ["update_task", { title: "oops" }],
    ["get_task_history", {}],
    ["claim_task", {}],
    ["close_task", {}],
    ["release_task", {}],
  ] as const) {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...args } } },
      deps,
    )
    const result = res?.result as { content?: { text: string }[]; isError?: boolean } | undefined
    assert.equal(result?.isError, true, `${name} should set isError=true for blank id`)
    assert.match(result?.content?.[0]?.text ?? "", /task id is required/i, name)
  }
  assert.equal(storeCalls, 0, "store.getTask must never be called for an empty id")
  assert.deepEqual(warnings, [], "empty id must never trigger a board-unreachable fail-open warning")
})
