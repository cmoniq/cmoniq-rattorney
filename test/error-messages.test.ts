import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, RequestContractEngine } from "../src/index.js"
import { parseArgs, strayArgumentsMessage } from "../src/cli/args.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"

/** Run the CLI and keep what it printed to stderr. */
async function runCliCapturingErrors(argv: string[]): Promise<{ code: number; stderr: string }> {
  return runCliInStore(argv, new MemoryStore())
}

/** Run the CLI against a store of the caller, and keep what it printed to stderr. */
async function runCliInStore(argv: string[], store: MemoryStore): Promise<{ code: number; stderr: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, stderr: capture.stderr.join("") }
  } finally {
    capture.restore()
  }
}

/** An engine with one session whose reading is recorded: one open request. */
async function engineWithOpenRequest(session: string): Promise<{ engine: RequestContractEngine; requestId: string }> {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session, prompt: "Add a health endpoint.", repo: "/repo" })
  const read = await engine.recordReading({
    session,
    facts: "Service lacks /health.",
    requests: [{ "requested-action": "add /health endpoint", "expected-result": "GET /health returns 200" }],
  })
  assert.equal(read.ok, true)
  return { engine, requestId: read.raisedIds![0] }
}

test("the parser remembers the flag whose value comes right before a positional argument", () => {
  const parsed = parseArgs(["--paths", "a", "b", "c", "--md", "d", "--", "e"])
  assert.equal(parsed.flags.paths, "a")
  assert.deepEqual(parsed.positional, ["b", "c", "d", "e"])
  assert.deepEqual(parsed.follows, ["paths", "paths", undefined, undefined])
})

test("--clear-chain is a switch: it does not swallow the id of the task", () => {
  const parsed = parseArgs(["--clear-chain", "task:1"])
  assert.equal(parsed.flags["clear-chain"], true)
  assert.deepEqual(parsed.positional, ["task:1"])
})

test("a list flag written with spaces is refused, and the refusal names the flag and the comma form", () => {
  const message = strayArgumentsMessage("request", "validation", [
    "--session", "ses_1", "--verdict", "completed", "--paths", "a.ts", "b.ts", "c.ts",
  ])
  assert.ok(message, "the stray paths are refused")
  const lines = message.split("\n")
  assert.equal(lines[0], "ERROR: rattorney request validation takes no positional arguments, but got 2 extra:")
  assert.deepEqual(lines.slice(1, 3), ["  b.ts", "  c.ts"])
  assert.match(lines[3], /The first follows --paths, which takes one value: join a list with commas \(--paths a,b,c\)/)
})

test("a refusal lists five stray arguments and counts the rest", () => {
  const strays = Array.from({ length: 8 }, (_, i) => `p${i}.ts`)
  const message = strayArgumentsMessage("request", "validation", ["--paths", "first.ts", ...strays])!
  assert.match(message, /but got 8 extra:/)
  assert.match(message, /  p4\.ts\n  … \(3 more\)/)
  assert.doesNotMatch(message, /p5\.ts/)
})

test("a subcommand that takes an id refuses a second one", () => {
  const message = strayArgumentsMessage("task", "show", ["task:1", "task:2"])!
  assert.match(message, /^ERROR: rattorney task show takes 1 positional argument \(<id>\), but got 1 extra:\n  task:2\n/)
  assert.match(message, /Give every other value to its flag/)
})

test("arguments in their place, and the groups that take lists, are not refused", () => {
  assert.equal(strayArgumentsMessage("request", "validation", ["--paths", "a.ts,b.ts"]), undefined)
  assert.equal(strayArgumentsMessage("task", "show", ["task:1", "--md"]), undefined)
  assert.equal(strayArgumentsMessage("commit", "approve", ["a.ts", "b.ts"]), undefined)
  assert.equal(strayArgumentsMessage("memory", "search", ["two", "words"]), undefined)
})

test("the CLI stops with exit code 2 on a stray argument, before it touches the store", async () => {
  const { code, stderr } = await runCliCapturingErrors([
    "request", "validation", "--session", "ses_1", "--verdict", "completed", "--paths", "a.ts", "b.ts",
  ])
  assert.equal(code, 2)
  assert.match(stderr, /^ERROR: rattorney request validation takes no positional arguments, but got 1 extra:\n  b\.ts/)
})

test("a validation of an unknown request id names the id and the open request of the session", async () => {
  const { engine, requestId } = await engineWithOpenRequest("ses_typo")
  const wrong = `${requestId.slice(0, -4)}999Z_r1`
  const res = await engine.recordValidation({ session: "ses_typo", requestId: wrong, verdict: "completed" })
  assert.equal(res.ok, false)
  const lines = res.message.split("\n")
  assert.equal(lines[0], `ERROR: no request ${wrong} in the records this checkout can read - the validation is not recorded.`)
  assert.equal(lines[1], `The open request of session ses_typo: ${requestId}.`)
  assert.match(lines[2], /^Name it instead \(the flag --request of the CLI, the field "request" of the tool\)\.$/)
  assert.match(lines[3], /While the remote server is down, a checkout reads only the requests recorded in it/)
})

test("a clarification of an unknown request id gets the same refusal, with its own purpose", async () => {
  const { engine } = await engineWithOpenRequest("ses_ask")
  const res = await engine.recordQuestion({ session: "ses_ask", requestId: "nope_r1", question: "Which port?" })
  assert.equal(res.ok, false)
  assert.match(res.message, /^ERROR: no request nope_r1 in the records this checkout can read - the clarification is not recorded\./)
})

test("a validation without a request id, in a session without records, says so and how to start", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const res = await engine.recordValidation({ session: "ses_empty", verdict: "completed" })
  assert.equal(res.ok, false)
  assert.equal(
    res.message,
    [
      "ERROR: session ses_empty has no open request - the validation is not recorded.",
      "No request of this session is in the records this checkout can read.",
      "Record the reading of the message first (the tool read_request), or name the request with --request.",
    ].join("\n"),
  )
})

test("an unknown request id in a session without an open request points at the reading", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const res = await engine.recordValidation({ session: "ses_none", requestId: "gone_r1", verdict: "completed" })
  assert.equal(res.ok, false)
  assert.match(res.message, /\nSession ses_none has no open request either: record the reading of the message first/)
})

test("an empty prompt is refused with the value that was received and the way out", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await assert.rejects(
    () => engine.recordPrompt({ session: "ses_empty", prompt: "   " }),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal(
        err.message,
        [
          "ERROR: the prompt of the session ses_empty is empty - the prompt is not recorded.",
          'The prompt was received as "   " (3 characters).',
          '  rattorney request prompt --session ses_empty --text "<prompt>" (the field "prompt" of the tool read_request)',
        ].join("\n"),
      )
      return true
    },
  )
})

/** The refusal of a command that was called without the values it takes: the verdict and the way out. */
const USAGE_REFUSALS: Array<{ argv: string[]; command: string; usage: string }> = [
  { argv: ["task"], command: "task", usage: "rattorney task <create|list|maintenance|ready|show|history|supersede-attempt|delivery|confirm-delivery|record-merge|claim|renew|release|handoff|update|snooze|focus-step|plan|verify|rename-check|note|link|edit|close|export> [options]" },
  { argv: ["request"], command: "request", usage: "rattorney request <prompt|reading|clarify|question|validation|response|status|session|thread|open|close|hold> [options]" },
  { argv: ["request", "prompt", "--text", " "], command: "request prompt", usage: 'rattorney request prompt --session <id> --text "<prompt>"' },
  { argv: ["request", "clarify"], command: "request clarify", usage: 'rattorney request clarify --session <id> [--request <id>] --question "<q1>" [--question "<q2>"] [--blocked-path "<path>"]' },
  { argv: ["request", "question"], command: "request question", usage: 'rattorney request question --session <id> [--request <id>] --question "<q1>" [--question "<q2>"] [--blocked-path "<path>"]' },
  { argv: ["request", "validation"], command: "request validation", usage: 'rattorney request validation --session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result "..."] [--evidence "..."] [--paths <a,b>] [--repo <dir>]' },
  { argv: ["request", "response", "--text", " "], command: "request response", usage: 'rattorney request response --session <id> --text "<response>"' },
  { argv: ["request", "thread"], command: "request thread", usage: "rattorney request thread (<id> | --request <id>)" },
  { argv: ["request", "close"], command: "request close", usage: "rattorney request close --kind accepted|superseded --ids <id1,id2>" },
  { argv: ["task", "create"], command: "task create", usage: 'rattorney task create --project <id> --title "<title>" [--chain <name>] [--blocked-by <id1,id2>] [--conflicts-with <id1,id2>] [--verify "<check>"]' },
  { argv: ["task", "show"], command: "task show", usage: "rattorney task show <id> [--session <id>] [--md] [--diff --since <time>]" },
  { argv: ["task", "history"], command: "task history", usage: "rattorney task history <id> [--md]" },
  { argv: ["task", "claim"], command: "task claim", usage: "rattorney task claim <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff] [--parallel]" },
  { argv: ["task", "renew"], command: "task renew", usage: "rattorney task renew <id> [--session <id>] [--lease-min <n>]" },
  { argv: ["task", "release"], command: "task release", usage: 'rattorney task release <id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] [--note "<md>"] [--status open|backlog|blocked]]' },
  { argv: ["task", "handoff"], command: "task handoff", usage: 'rattorney task handoff <id> --to agent|human --summary "<text>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note "<md>"] [--status open|backlog|blocked] [--session <id>] [--force]' },
  { argv: ["task", "note"], command: "task note", usage: 'rattorney task note <id> --text "<md>" [--kind handoff|problem|info|decision] [--approval-id <id> --content-hash <sha256>]' },
  { argv: ["task", "edit"], command: "task edit", usage: "rattorney task edit <id>" },
  { argv: ["task", "close"], command: "task close", usage: "rattorney task close <id> [--resolution completed|dropped|declined|superseded] [--force]" },
  { argv: ["task", "update"], command: "task update", usage: 'rattorney task update <id> [--title "<title>"] [--body "<md>" | --body-file <path> | --stdin] [--project <id>] [--chain <name> | --clear-chain] [--blocked-by <id1,id2> | --clear-blocked-by] [--conflicts-with <id1,id2> | --clear-conflicts-with] [--expect <old1,old2|none>] [--status backlog|open|ongoing|blocked] [--batch-model <model> --room-estimate <share>]' },
  { argv: ["task", "plan"], command: "task plan", usage: 'rattorney task plan <id> --json \'{"kind":"windows","windows":[{"start":"<iso>","end":"<iso>"}]}\'' },
  { argv: ["task", "verify"], command: "task verify", usage: 'rattorney task verify <id> (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]' },
  { argv: ["task", "rename-check"], command: "task rename-check", usage: 'rattorney task rename-check <id> (--index <1-based> | --check "<exact>") --new-check "<new text>"' },
  { argv: ["incident"], command: "incident", usage: "rattorney incident <open|list|show|update> [options]" },
  { argv: ["incident", "open"], command: "incident open", usage: 'rattorney incident open --project <id> --title "<title>" [--severity low|medium|high|critical] [--evidence "..."]' },
  { argv: ["incident", "show"], command: "incident show", usage: "rattorney incident show <id>" },
  { argv: ["incident", "update"], command: "incident update", usage: 'rattorney incident update <id> [--status investigating|mitigated|resolved] [--evidence "..."] [--root-cause "..."] [--link-task <taskId>]' },
  { argv: ["memory"], command: "memory", usage: "rattorney memory <add|list|show|search|import|export> [options]" },
  { argv: ["memory", "add"], command: "memory add", usage: 'rattorney memory add --title "<title>" (--body "<md>" | --body-file <path> | --stdin) [--kind decision|mechanism|preference|episode] [--date YYYY-MM-DD] [--tags a,b] [--id <id>] [--supersedes <id1,id2>]' },
  { argv: ["memory", "show"], command: "memory show", usage: "rattorney memory show <id> [--as-json]" },
  { argv: ["memory", "search"], command: "memory search", usage: 'rattorney memory search "<text>" [--kind decision|mechanism|preference|episode] [--tags a,b] [--since d] [--until d] [--include-superseded] [--as-json]' },
  { argv: ["memory", "import"], command: "memory import", usage: "rattorney memory import --dir <folder> [--index <index.json>] [--dry-run]" },
  { argv: ["memory", "export"], command: "memory export", usage: "rattorney memory export --out <folder>" },
  { argv: ["config"], command: "config", usage: "rattorney config <show|set|feature|migrate> [options]" },
  { argv: ["charter"], command: "charter", usage: "rattorney charter <init|validate|show|render|audit> [options]" },
  { argv: ["hook"], command: "hook", usage: "rattorney hook <install|commit-msg|pre-commit|pre-merge-commit|post-commit|pre-push> [options]" },
  { argv: ["reqflect"], command: "reqflect", usage: "rattorney reqflect <command> [options]" },
]

test("every command called without required arguments names the command, cause, and usage", async () => {
  for (const { argv, command, usage } of USAGE_REFUSALS) {
    const { code, stderr } = await runCliCapturingErrors(argv)
    assert.equal(code, 2, argv.join(" "))
    assert.equal(
      stderr,
      [
        `REFUSED: rattorney ${command} was not given the arguments it needs.`,
        "The command was called without the values it takes.",
        `  ${usage}`,
        "",
      ].join("\n"),
      argv.join(" "),
    )
  }
})

/** The refusal of a value that the command does not take: the verdict and the known values. */
const UNKNOWN_VALUE_REFUSALS: Array<{ argv: string[]; subject: string; value: string; known: string }> = [
  { argv: ["incident", "open", "--project", "rattorney", "--title", "x", "--severity", "huge"], subject: "severity", value: "huge", known: "low, medium, high, critical" },
  { argv: ["task", "list", "--status", "weird"], subject: "task status", value: "weird", known: "backlog, open, ongoing, blocked, resolved, dropped, declined, superseded" },
  { argv: ["task", "note", "task:2026-12-08-nope", "--text", "x", "--kind", "weird"], subject: "note kind", value: "weird", known: "handoff, problem, info, decision" },
  { argv: ["task", "close", "task:2026-12-08-nope", "--resolution", "weird"], subject: "resolution", value: "weird", known: "completed, dropped, declined, superseded" },
  { argv: ["task", "update", "task:2026-12-08-nope", "--status", "weird"], subject: "status", value: "weird", known: "backlog, open, ongoing, blocked" },
]

test("unknown enum values name the invalid value and the known values", async () => {
  for (const { argv, subject, value, known } of UNKNOWN_VALUE_REFUSALS) {
    const { code, stderr } = await runCliCapturingErrors(argv)
    assert.equal(code, 2, argv.join(" "))
    assert.equal(
      stderr,
      [
        `REFUSED: ${subject} "${value}" is not a value this command takes.`,
        `Known values: ${known}.`,
        "",
      ].join("\n"),
      argv.join(" "),
    )
  }
})

/** The refusal of a record that is not in the store: the verdict and the place that was looked up. */
const NOT_FOUND_REFUSALS: Array<{ argv: string[]; subject: string; id: string; where: string }> = [
  { argv: ["task", "show", "task:2026-12-08-nope"], subject: "task", id: "task:2026-12-08-nope", where: "the tasks of this store" },
  { argv: ["incident", "show", "inc:2026-12-08-nope"], subject: "incident", id: "inc:2026-12-08-nope", where: "the incidents of this store" },
  { argv: ["incident", "update", "inc:2026-12-08-nope", "--link-task", "task:2026-12-08-nope"], subject: "incident", id: "inc:2026-12-08-nope", where: "the incidents of this store" },
  { argv: ["memory", "show", "mem_2026-11-28_nope"], subject: "memory", id: "mem_2026-11-28_nope", where: "the memories of this store" },
]

test("not-found refusals name the record, store, and nearest ID when prefix is dropped or typoed", async () => {
  for (const { argv, subject, id, where } of NOT_FOUND_REFUSALS) {
    const { code, stderr } = await runCliCapturingErrors(argv)
    assert.equal(code, 1, argv.join(" "))
    assert.equal(
      stderr,
      [
        `REFUSED: no ${subject} ${id} was found.`,
        `Looked in ${where}.`,
        "",
      ].join("\n"),
      argv.join(" "),
    )
  }

  // Nearest-ID hints for typoed or prefix-dropped task, incident, and memory IDs.
  const store = new MemoryStore()
  await runCliInStore(["task", "create", "--project", "rattorney", "--title", "Alpha work"], store)
  const [createdTask] = await store.listTasks()
  const missingTask = createdTask.value.id.replace(/-work$/, "").slice(0, -1)
  const taskHint = await runCliInStore(["task", "show", missingTask], store)
  assert.equal(taskHint.code, 1)
  assert.equal(
    taskHint.stderr,
    [
      `REFUSED: no task ${missingTask} was found.`,
      "Looked in the tasks of this store.",
      `The nearest is ${createdTask.value.id}.`,
      `  rattorney task show ${createdTask.value.id}`,
      "",
    ].join("\n"),
  )

  const bareTask = createdTask.value.id.replace(/^task:/, "")
  const bareTaskRes = await runCliInStore(["task", "show", bareTask], store)
  assert.equal(bareTaskRes.code, 1)
  assert.equal(
    bareTaskRes.stderr,
    [
      `REFUSED: no task ${bareTask} was found.`,
      "Looked in the tasks of this store.",
      `The nearest is ${createdTask.value.id}.`,
      `  rattorney task show ${createdTask.value.id}`,
      "",
    ].join("\n"),
  )

  await runCliInStore(["incident", "open", "--project", "rattorney", "--title", "Prefix drop", "--severity", "low"], store)
  const [createdInc] = await store.listIncidents()
  const bareInc = createdInc.value.id.replace(/^inc:/, "")
  const incShow = await runCliInStore(["incident", "show", bareInc], store)
  assert.equal(incShow.code, 1)
  assert.equal(
    incShow.stderr,
    [
      `REFUSED: no incident ${bareInc} was found.`,
      "Looked in the incidents of this store.",
      `The nearest is ${createdInc.value.id}.`,
      `  rattorney incident show ${createdInc.value.id}`,
      "",
    ].join("\n"),
  )
  const incUpdate = await runCliInStore(["incident", "update", bareInc, "--status", "investigating"], store)
  assert.equal(incUpdate.code, 1)
  assert.equal(
    incUpdate.stderr,
    [
      `REFUSED: no incident ${bareInc} was found.`,
      "Looked in the incidents of this store.",
      `The nearest is ${createdInc.value.id}.`,
      "",
    ].join("\n"),
  )

  await runCliInStore(["memory", "add", "--title", "Prefix lesson", "--body", "Keep prefixes."], store)
  const [createdMem] = await store.listMemories()
  const bareMem = createdMem.value.id.replace(/^mem_/, "")
  const memShow = await runCliInStore(["memory", "show", bareMem], store)
  assert.equal(memShow.code, 1)
  assert.equal(
    memShow.stderr,
    [
      `REFUSED: no memory ${bareMem} was found.`,
      "Looked in the memories of this store.",
      `The nearest is ${createdMem.value.id}.`,
      `  rattorney memory show ${createdMem.value.id}`,
      "",
    ].join("\n"),
  )
})

/** The refusal of a step that broke: the verdict and the cause the error names. */
const FAILED_REFUSALS: Array<{ argv: string[]; action: string; cause: string }> = [
  { argv: ["task", "claim", "task:2026-12-08-nope", "--session", "ses_test"], action: "claiming the task task:2026-12-08-nope", cause: "Task task:2026-12-08-nope does not exist." },
  { argv: ["task", "release", "task:2026-12-08-nope", "--session", "ses_test"], action: "releasing the task task:2026-12-08-nope", cause: "Task task:2026-12-08-nope does not exist." },
  { argv: ["task", "close", "task:2026-12-08-nope"], action: "closing the task task:2026-12-08-nope", cause: "Task task:2026-12-08-nope does not exist." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--expect", "x", "--blocked-by", "a"], action: "updating the task task:2026-12-08-nope", cause: "Task task:2026-12-08-nope does not exist." },
]

test("failed command steps name what did not happen and why", async () => {
  for (const { argv, action, cause } of FAILED_REFUSALS) {
    const { code, stderr } = await runCliCapturingErrors(argv)
    assert.equal(code, 1, argv.join(" "))
    assert.equal(stderr, [`ERROR: ${action} did not happen.`, cause, ""].join("\n"), argv.join(" "))
  }
})

/** The refusal of a command that is missing a flag: the verdict, the cause and the way out. */
const MISSING_FLAG_REFUSALS: Array<{ argv: string[]; verdict: string; why: string; wayOut?: string }> = [
  { argv: ["commit", "approve"], verdict: "REFUSED: rattorney commit approve needs paths, --staged, or --all.", why: "Name the paths the approval covers, pass --staged for currently staged files, or pass --all on purpose.", wayOut: "  rattorney commit approve --staged" },
  { argv: ["commit", "check-tree"], verdict: "REFUSED: rattorney commit check-tree needs --tree <sha>.", why: "The command was called without the tree it checks.", wayOut: "  rattorney commit check-tree --tree <sha>" },
  { argv: ["task", "plan", "task:2026-12-08-nope"], verdict: "REFUSED: rattorney task plan needs --json '<room plan>'.", why: "The command was called without the room plan it writes.", wayOut: '  rattorney task plan <id> --json \'{"kind":"windows","windows":[{"start":"<iso>","end":"<iso>"}]}\'' },
  { argv: ["incident", "update", "inc:2026-12-08-nope"], verdict: "REFUSED: rattorney incident update needs one of --status, --evidence, --root-cause, --link-task, --tags, --clear-tags, --add-tag, or --remove-tag.", why: "The command was called without the value that says what changes.", wayOut: "  rattorney incident update <id> --status investigating" },
  { argv: ["task", "update", "task:2026-12-08-nope"], verdict: "REFUSED: rattorney task update needs a change to name.", why: "Name what changes: --title, --body/--body-file/--stdin, --project <id>, --chain <name>, --clear-chain, --tags <t1,t2>, --clear-tags, --add-tag <t1,t2>, --remove-tag <t1,t2>, --blocked-by <id1,id2>, --clear-blocked-by, --conflicts-with <id1,id2>, --clear-conflicts-with, --requirements <id1,id2>, --status backlog|open|ongoing|blocked, --task-focus <json>, --wake-after/--wake-cue/--clear-wake-up, --handoff-to/--handoff-summary/--handoff-host/--handoff-after/--clear-handoff, or --batch-model <model> --room-estimate <share>." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--chain", "x", "--clear-chain"], verdict: "REFUSED: rattorney task update needs --chain <name> or --clear-chain.", why: "The command was called without the chain it sets or removes." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--blocked-by", "a", "--clear-blocked-by"], verdict: "REFUSED: rattorney task update needs one way to change the predecessors.", why: "--blocked-by <id1,id2> sets them, --clear-blocked-by removes them." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--blocked-by", ""], verdict: "REFUSED: rattorney task update needs the predecessors it sets.", why: "Name the predecessors: --blocked-by <id1,id2>." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--conflicts-with", "a", "--clear-conflicts-with"], verdict: "REFUSED: rattorney task update needs one way to change the conflicting tasks.", why: "--conflicts-with <id1,id2> sets them, --clear-conflicts-with removes them." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--conflicts-with", ""], verdict: "REFUSED: rattorney task update needs the conflicting tasks it sets.", why: "Name the conflicting tasks: --conflicts-with <id1,id2>." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--expect", ""], verdict: "REFUSED: rattorney task update needs the predecessors you expect.", why: "Name the predecessors you expect: --expect <old1,old2> or --expect none." },
  { argv: ["task", "update", "task:2026-12-08-nope", "--status", ""], verdict: "REFUSED: rattorney task update needs a status it takes.", why: "Name the status: --status backlog, --status open, --status ongoing, --status blocked." },
  { argv: ["task", "verify", "task:2026-12-08-nope", "--status", "passed"], verdict: "REFUSED: rattorney task verify needs one verification item.", why: "Name the verification item by --index or by --check, not by both and not by neither." },
  { argv: ["task", "verify", "task:2026-12-08-nope", "--status", "passed", "--index", "x"], verdict: "REFUSED: rattorney task verify needs a 1-based index.", why: '--index must be a 1-based integer, but "x" is not one.' },
]

test("missing-flag refusals name the missing flag, cause, and way out", async () => {
  for (const { argv, verdict, why, wayOut } of MISSING_FLAG_REFUSALS) {
    const { code, stderr } = await runCliCapturingErrors(argv)
    assert.equal(code, 2, argv.join(" "))
    assert.equal(stderr.split("\n")[0], verdict, argv.join(" "))
    assert.equal(stderr.split("\n")[1], why, argv.join(" "))
    if (wayOut !== undefined) assert.equal(stderr.split("\n")[2], wayOut, argv.join(" "))
  }
})

test("the refusal of a task update that sets the status of a closed task names the way out", async () => {
  const { code, stderr } = await runCliCapturingErrors(["task", "update", "task:2026-12-08-nope", "--status", "resolved"])
  assert.equal(code, 2)
  assert.equal(
    stderr,
    [
      "REFUSED: rattorney task update cannot set the status of a closed task.",
      "Task task:2026-12-08-nope is closed with `rattorney task close task:2026-12-08-nope` - closing checks the verification checklist.",
      "",
    ].join("\n"),
  )
})

test("the note of reqflect carries the fact and the way to act on it", async () => {
  const { code, stderr } = await runCliCapturingErrors(["reqflect", "task", "list"])
  assert.equal(code, 0)
  assert.match(stderr, /^NOTE: Governing requirements: SRQ-RAT-014\nReview them with: rattorney reqflect feedback <SRQ-ID> --kind requirement\|alignment\|proposal\n/)
})
