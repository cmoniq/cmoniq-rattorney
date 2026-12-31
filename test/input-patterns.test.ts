import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleRattorneyMcpRequest, MemoryStore, RATTORNEY_MCP_TOOLS, RequestContractEngine, WorkEngine } from "../src/index.js"
import { ALLOWED_READING_REQUEST_KEYS, ALLOWED_READING_TOP_KEYS, INPUT_MAX_LENGTHS, INPUT_PATTERN_SOURCES, TITLE_RULE } from "../src/core/input-patterns.js"
import { runCliCapture } from "./work-cli-helpers.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { constraintsOf, schemaRefuses } from "./json-schema-lite.js"
import { TEST_PROJECTS } from "./projects.js"

// --- input-patterns.test.ts ---
{
/** A requirement id that breaks the shape of the rule: the prefix is lowercase. */
const BAD_REQUIREMENT_ID = "SRQ-rat-140"

/** A title that breaks the length of the rule: one character too long. */
const BAD_TITLE = "x".repeat((TITLE_RULE.maxLength ?? 65) + 1)

/** A chain that breaks the shape of the rule: it carries spaces and upper case. */
const BAD_CHAIN = "Rattorney CLI"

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

/** The schema of the MCP tool of a name. */
function mcpSchema(name: string): Record<string, unknown> {
  const tool = RATTORNEY_MCP_TOOLS.find((entry) => entry.name === name)
  assert.ok(tool, `the MCP server offers the tool ${name}`)
  return tool.inputSchema as unknown as Record<string, unknown>
}

test("every tool schema takes its patterns and its lengths from the input patterns", () => {
  const mcpSchemas = RATTORNEY_MCP_TOOLS.map((tool) => ({
    name: `mcp:${tool.name}`,
    schema: tool.inputSchema as unknown,
  }))

  assert.ok(mcpSchemas.length > 0, "the MCP server offers tools")

  let constraints = 0
  for (const { name, schema } of mcpSchemas) {
    for (const constraint of constraintsOf(schema)) {
      constraints += 1
      if (constraint.pattern !== undefined) {
        assert.ok(
          INPUT_PATTERN_SOURCES.includes(constraint.pattern),
          `${name} carries the pattern ${constraint.pattern}, which the input patterns do not define`,
        )
      }
      if (constraint.maxLength !== undefined) {
        assert.ok(
          INPUT_MAX_LENGTHS.includes(constraint.maxLength),
          `${name} carries the length ${constraint.maxLength}, which the input patterns do not define`,
        )
      }
    }
  }
  // The walk is not vacuous: the rules of the specification are in the schemas.
  assert.ok(constraints >= 3, `the schemas carry ${constraints} constraints of the input rules`)
})

test("the schema and the service refuse the same broken requirement id and title", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)

  const broken = {
    requests: [
      {
        title: BAD_TITLE,
        "requested-action": "refuse the broken values",
        "expected-result": "broken values are refused",
        requirements: [BAD_REQUIREMENT_ID],
      },
    ],
  }

  // The schema of the tool refuses the call before the service ever sees it.
  assert.equal(schemaRefuses(mcpSchema("read_request"), broken), true)

  // The service refuses the same call, and names both broken values.
  await engine.recordPrompt({ session: "ses_patterns", prompt: "Refuse the broken values." })
  const res = await engine.recordReading({ session: "ses_patterns", ...broken })
  assert.equal(res.ok, false)
  assert.equal(res.violations?.length, 2)
  assert.match(res.message, /title/)
  assert.match(res.message, new RegExp(BAD_TITLE))
  assert.match(res.message, /65 characters/)
  assert.match(res.message, new RegExp(BAD_REQUIREMENT_ID))
  assert.match(res.message, /\^\(PRQ\|UC\|SRQ\)-/)
})

test("the schema and the service refuse the same broken chain", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)

  const broken = { title: "A task", project: "rattorney", chain: BAD_CHAIN }
  assert.equal(schemaRefuses(mcpSchema("create_task"), broken), true)

  const res = await work.createTask(broken)
  assert.equal(res.ok, false)
  assert.equal(res.violations?.length, 1)
  assert.match(res.detail ?? "", /chain/)
  assert.match(res.detail ?? "", new RegExp(BAD_CHAIN))
  assert.match(res.detail ?? "", /\^\[a-z0-9\]/)
})

test("the schema, service, CLI, and MCP refuse broken taskFocus[] and focusStep fields alike (SRQ-RAT-181)", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { readCatalog: () => undefined })

  const badFocus = {
    title: "Broken focus task",
    project: "rattorney",
    taskFocus: [
      {
        label: "x".repeat(241),
        required: { abilities: ["badprefix:nope"] },
        extraKey: "nope",
      },
    ],
  }
  assert.equal(schemaRefuses(mcpSchema("create_task"), badFocus), true)

  const engineRes = await work.createTask(badFocus as never)
  assert.equal(engineRes.ok, false)
  assert.ok((engineRes.violations?.length ?? 0) >= 3)
  assert.match(engineRes.detail ?? "", /240 characters/)
  assert.match(engineRes.detail ?? "", /unknown field "extraKey"/)
  assert.match(engineRes.detail ?? "", /\^\(domain\|target\|use\|reminder\|skill\):/)

  const cliOut = await runCliCapture(
    [
      "task",
      "create",
      "--project",
      "rattorney",
      "--title",
      "CLI bad focus",
      "--task-focus",
      JSON.stringify(badFocus.taskFocus),
    ],
    store,
  )
  assert.equal(cliOut.code, 1)
  assert.match(cliOut.err, /unknown field "extraKey"/)

  const badStep = { id: "task:1", focusStep: { action: "conclude", evidence: "ok", bogus: 1 } }
  assert.equal(schemaRefuses(mcpSchema("update_task"), badStep), true)
  const stepRes = await work.updateFocusStep({ taskId: "task:1", ...badStep.focusStep } as never)
  assert.equal(stepRes.ok, false)
  assert.match(stepRes.detail ?? "", /unknown field "bogus"/)
})

test("a call with broken values is refused whole: nothing is recorded", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)

  await engine.recordPrompt({ session: "ses_whole", prompt: "Do the work." })
  const res = await engine.recordReading({
    session: "ses_whole",
    requests: [
      {
        title: BAD_TITLE,
        "requested-action": "the first deliverable",
        "expected-result": "the first deliverable is done",
        requirements: [BAD_REQUIREMENT_ID],
      },
      {
        title: "A good title",
        "requested-action": "the second deliverable",
        "expected-result": "the second deliverable is done",
        requirements: ["SRQ-RAT-140"],
      },
    ],
  })

  assert.equal(res.ok, false)
  assert.equal(res.violations?.length, 2)
  // The whole call is refused: not even the good request of the call is recorded.
  const records = await store.listMessagesBySession("ses_whole")
  assert.equal(records[records.length - 1].requests.length, 0)
})

test("each refused focus is one refusal event in the archive, and its answer names the refusal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-focus-archive-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  setLogger(createRattorneyLogger({ dir, env: {} }))
  t.after(() => closeLogger())

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  const session = "ses_focus_archive"
  await engine.recordPrompt({ session, prompt: "Do the work." })
  const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config") }
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { session, ...args } } },
      { engine, store, work: new WorkEngine(store), defaultSession: session, env, warn: () => {} },
    )
    return JSON.stringify(res?.result)
  }

  assert.match(await call("focus_work", { abilities: ["domain:x"], requests: ["r9"] }), /"REFUSED: the focus did not change/)
  assert.match(await call("focus_work", { profile: "nonexistent" }), /"REFUSED: the focus did not change/)
  assert.match(await call("read_request", { focus: "wrong", requests: [] }), /Reading rejected/)
  closeLogger()

  const events = archiveLines(dir).filter((line) => line.includes("rattorney.focus.refused"))
  assert.deepEqual(
    events.map((line) => /kind=([a-z-]+)/.exec(line)?.[1]),
    ["unknown-request", "invalid-focus", "invalid-reading-focus"],
  )
})

test("each refused value is one event in the archive", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-refusal-archive-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  setLogger(createRattorneyLogger({ dir, env: {} }))
  t.after(() => closeLogger())

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          prompt: "Do the work.",
          requests: [
            {
              title: BAD_TITLE,
              "requested-action": "refuse the broken values",
              "expected-result": "broken values are refused",
              requirements: [BAD_REQUIREMENT_ID],
            },
          ],
        },
      },
    },
    {
      engine,
      store,
      work: new WorkEngine(store),
      defaultSession: "ses_archive",
      warn: () => {},
    },
  )
  assert.ok(res)
  closeLogger()

  const events = archiveLines(dir).filter((line) => line.includes("event=rattorney.input.refused"))
  // One event per refused value - the two broken values of the call.
  assert.equal(events.length, 2)
  assert.ok(
    events.some((line) => line.includes("title") && line.includes("65 characters")),
    "the archive names the field and the rule of the title",
  )
  assert.ok(
    events.some((line) => line.includes("requirements") && line.includes("SRQ")),
    "the archive names the field and the rule of the requirement id",
  )
})

test("read_request schema keys stay aligned with ALLOWED_READING_TOP_KEYS and ALLOWED_READING_REQUEST_KEYS", () => {
  const schema = mcpSchema("read_request")
  const topProps = schema.properties as Record<string, unknown>
  assert.deepEqual(Object.keys(topProps).sort(), [...ALLOWED_READING_TOP_KEYS].sort())
  assert.equal(schema.additionalProperties, false)

  const items = (topProps.requests as { items: Record<string, unknown> }).items
  const reqProps = items.properties as Record<string, unknown>
  assert.deepEqual(Object.keys(reqProps).sort(), [...ALLOWED_READING_REQUEST_KEYS].sort())
  assert.equal(items.additionalProperties, false)
  assert.deepEqual(items.required, ["requested-action", "expected-result"])
})

test("schema and service refuse unknown, quote-wrapped, and snake_case reading keys with helpful hints", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_keys", prompt: "Fix the timeout." })

  const badKeys = {
    facts: "User wants the timeout fixed.",
    summary: "invented top key",
    '"self-disclosure"': "wrapped quote key",
    requests: [
      {
        title: "Fix timeout",
        "requested-action": "raise timeout",
        "expected-result": "timeout is 30s",
        '"expected-result"': "wrapped request key",
        expected_result: "snake_case key",
      },
    ],
  }

  assert.equal(schemaRefuses(mcpSchema("read_request"), badKeys), true)

  const res = await engine.recordReading({ session: "ses_keys", ...badKeys } as never)
  assert.equal(res.ok, false)
  assert.equal(res.violations?.length, 4)
  assert.match(res.message, /summary/)
  assert.match(res.message, /did you mean "self-disclosure"\?/)
  assert.match(res.message, /wrapped in literal quotes/)
  assert.match(res.message, /did you mean "expected-result"\?/)

  // MCP tool path also refuses unknown top-level keys instead of dropping them silently.
  const mcpReply = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: { session: "ses_keys", ...badKeys },
      },
    },
    { engine, store, work: new WorkEngine(store), defaultSession: "ses_keys", warn: () => {} },
  )
  const text = (mcpReply?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
  assert.match(text, /Reading rejected/)
  assert.match(text, /summary/)
})

test("schema, service, and CLI refuse empty request objects or missing requested-action / expected-result", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_req_fields", prompt: "Do the thing." })

  const emptyReq = { requests: [{}] }
  assert.equal(schemaRefuses(mcpSchema("read_request"), emptyReq), true)

  const engineRes = await engine.recordReading({ session: "ses_req_fields", ...emptyReq } as never)
  assert.equal(engineRes.ok, false)
  assert.equal(engineRes.violations?.length, 2)
  assert.match(engineRes.message, /requests\[0\]\.requested-action/)
  assert.match(engineRes.message, /requests\[0\]\.expected-result/)

  const blankRes = await engine.recordReading({
    session: "ses_req_fields",
    requests: [{ "requested-action": "   ", "expected-result": "" }],
  })
  assert.equal(blankRes.ok, false)
  assert.equal(blankRes.violations?.length, 2)

  // CLI --json refuses unknown keys and missing required fields with exit code 1.
  const cliOut = await runCliCapture(
    ["request", "reading", "--session", "ses_req_fields", "--json", JSON.stringify({ requests: [{ text: "wrong" }] })],
    store,
  )
  assert.equal(cliOut.code, 1)
  assert.match(cliOut.out, /Reading rejected/)
  assert.match(cliOut.out, /"text"/)
  assert.match(cliOut.out, /requested-action/)
  assert.match(cliOut.out, /expected-result/)
})

test("CLI and MCP refuse self-disclosure and mood on governing messages of origin program (SRQ-RAT-177, SRQ-RAT-143)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_prog_ifaces", prompt: "Run scheduled task t-999.", origin: "program" })

  const payload = {
    facts: "Scheduled runner dispatched task t-999.",
    "self-disclosure": "Runner wants speed.",
    mood: [{ target: "queue", sentiment: "impatient" }],
    requests: [
      {
        title: "Run task t-999",
        "requested-action": "execute task t-999",
        "expected-result": "task t-999 completes",
        "higher-goal": "keep nightly queue green",
      },
    ],
  }

  // CLI refuses both fields with structured rule and example.
  const cliOut = await runCliCapture(
    ["request", "reading", "--session", "ses_prog_ifaces", "--json", JSON.stringify(payload)],
    store,
  )
  assert.equal(cliOut.code, 1)
  const cliJson = JSON.parse(cliOut.out) as {
    ok: boolean
    message: string
    violations: Array<{ field: string; rule: string; example: string }>
  }
  assert.equal(cliJson.ok, false)
  assert.deepEqual(cliJson.violations.map((v) => v.field).sort(), ["mood", "self-disclosure"])
  assert.match(cliJson.message, /Reading rejected/)
  assert.match(cliJson.message, /self-disclosure/)
  assert.match(cliJson.message, /mood/)
  assert.match(cliJson.message, /origin "program"/)
  assert.match(cliJson.message, /the example:/)

  // Even a malformed mood on origin=program gets the origin refusal directly (not a format hint).
  const badMoodRes = await engine.recordReading({
    session: "ses_prog_ifaces",
    mood: "impatient" as never,
    requests: payload.requests,
  })
  assert.equal(badMoodRes.ok, false)
  assert.deepEqual(badMoodRes.violations?.map((v) => v.field), ["mood"])
  assert.match(badMoodRes.message, /origin "program"/)

  // MCP refuses the same call across its interface as well.
  const mcpReply = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: { session: "ses_prog_ifaces", ...payload },
      },
    },
    { engine, store, work: new WorkEngine(store), defaultSession: "ses_prog_ifaces", warn: () => {} },
  )
  const mcpText = (mcpReply?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
  assert.match(mcpText, /Reading rejected/)
  assert.match(mcpText, /self-disclosure/)
  assert.match(mcpText, /mood/)
  assert.match(mcpText, /origin "program"/)
  // The refusal names the rule and an example of a valid reading on every interface.
  assert.match(mcpText, /the rule:/)
  assert.match(mcpText, /the example:/)

  // Omitting self-disclosure and mood succeeds over CLI while keeping facts and higher-goal.
  const cleanPayload = {
    facts: payload.facts,
    requests: payload.requests,
  }
  const okCli = await runCliCapture(
    ["request", "reading", "--session", "ses_prog_ifaces", "--json", JSON.stringify(cleanPayload)],
    store,
  )
  assert.equal(okCli.code, 0)
})
}

// --- four-ears-input-rules.test.ts ---
{
test("CLI, MCP, and engine refuse desire phrases and filler in mood.sentiment and empty mood.target", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_mood_rules", prompt: "Retire the blue active indicator color." })

  const badPayload = {
    facts: "The active state currently uses blue across the workflow UI.",
    "self-disclosure": "None.",
    mood: [
      { target: "", sentiment: "neutral" },
      { target: "blue active indicator color", sentiment: "wants it retired" },
      { target: "animation smoothness", sentiment: "needs clean refactor" },
    ],
    requests: [
      {
        title: "Retire blue active indicator color",
        "requested-action": "Replace blue active indicator highlights with the Cmoniq active ink.",
        "expected-result": "No blue active indicator color remains in the rendered CSS.",
      },
    ],
  }

  const engineRes = await engine.recordReading({ session: "ses_mood_rules", ...badPayload })
  assert.equal(engineRes.ok, false)
  assert.equal(engineRes.violations?.length, 5)
  assert.match(engineRes.message, /self-disclosure/)
  assert.match(engineRes.message, /mood\[0\]\.target/)
  assert.match(engineRes.message, /mood\[0\]\.sentiment/)
  assert.match(engineRes.message, /mood\[1\]\.sentiment/)
  assert.match(engineRes.message, /wants it retired/)
  assert.match(engineRes.message, /mood\[2\]\.sentiment/)
  assert.match(engineRes.message, /desires and requested changes belong in requests\[\]/)

  // CLI returns exit code 1 with the structured violations.
  const cliOut = await runCliCapture(
    ["request", "reading", "--session", "ses_mood_rules", "--json", JSON.stringify(badPayload)],
    store,
  )
  assert.equal(cliOut.code, 1)
  assert.match(cliOut.out, /Reading rejected/)
  assert.match(cliOut.out, /wants it retired/)

  // MCP returns the same structured refusal.
  const mcpReply = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "read_request", arguments: { session: "ses_mood_rules", ...badPayload } },
    },
    { engine, store, work: new WorkEngine(store), defaultSession: "ses_mood_rules", warn: () => {} },
  )
  const text = (mcpReply?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
  assert.match(text, /Reading rejected/)
  assert.match(text, /wants it retired/)
  assert.match(text, /self-disclosure/)
})

test("engine refuses normalized copy-paste across distinct four-ears fields", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_dup_ears", prompt: "Fix the hook order." })

  const duplicated = await engine.recordReading({
    session: "ses_dup_ears",
    facts: "the developer asks to fix the hook order.",
    "self-disclosure": "the developer wants to fix the hook order!",
    requests: [
      {
        title: "Fix hook order",
        "requested-action": "Fix the hook order",
        "expected-result": "fix the hook order.",
        "higher-goal": "Fix the hook order",
      },
    ],
  })
  assert.equal(duplicated.ok, false)
  const fields = (duplicated.violations ?? []).map((v) => v.field).sort()
  assert.deepEqual(fields, [
    "facts",
    "requests[0].expected-result",
    "requests[0].higher-goal",
    "self-disclosure",
    "self-disclosure",
    "self-disclosure",
  ])
  assert.match(duplicated.message, /duplicates/)

  // Option-choice wrapper copying requested-action verbatim into facts is also refused.
  const choiceCopy = await engine.recordReading({
    session: "ses_dup_ears",
    facts: "User chose 1A: fix the hook order.",
    requests: [
      {
        title: "Fix hook order",
        "requested-action": "Fix the hook order",
        "expected-result": "Hook order tests pass on Turn 1.",
      },
    ],
  })
  assert.equal(choiceCopy.ok, false)
  assert.deepEqual((choiceCopy.violations ?? []).map((v) => v.field), ["facts"])
  assert.match(choiceCopy.message, /duplicates/)
})

test("CLI, MCP, and engine refuse desire-led self-disclosure while accepting value-framed self-disclosure", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_sd_desire", prompt: "A" })

  for (const badSd of [
    "Wants to move straight into Slice 2 packaging.",
    "User wants the release pipeline automated.",
    "The developer needs stricter CI checks.",
  ]) {
    const res = await engine.recordReading({
      session: "ses_sd_desire",
      "self-disclosure": badSd,
      requests: [
        {
          title: "Prepare Slice 2 packaging",
          "requested-action": "Update package metadata and run tarball checks.",
          "expected-result": "Tarball leak check exits 0 with zero findings.",
        },
      ],
    })
    assert.equal(res.ok, false, `expected refusal for "${badSd}"`)
    assert.deepEqual((res.violations ?? []).map((v) => v.field), ["self-disclosure"])
    assert.match(res.message, /task-desire leads/)
    assert.match(res.message, /the example:/)
  }

  const badPayload = {
    "self-disclosure": "Wants to move straight into Slice 2 packaging.",
    requests: [
      {
        title: "Prepare Slice 2 packaging",
        "requested-action": "Update package metadata and run tarball checks.",
        "expected-result": "Tarball leak check exits 0 with zero findings.",
      },
    ],
  }
  const cliOut = await runCliCapture(
    ["request", "reading", "--session", "ses_sd_desire", "--json", JSON.stringify(badPayload)],
    store,
  )
  assert.equal(cliOut.code, 1)
  assert.match(cliOut.out, /Reading rejected/)
  assert.match(cliOut.out, /self-disclosure/)

  const mcpReply = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "read_request", arguments: { session: "ses_sd_desire", ...badPayload } },
    },
    { engine, store, work: new WorkEngine(store), defaultSession: "ses_sd_desire", warn: () => {} },
  )
  const mcpText = (mcpReply?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
  assert.match(mcpText, /Reading rejected/)
  assert.match(mcpText, /self-disclosure/)

  // Value-framed self-disclosure is accepted cleanly.
  const okRes = await engine.recordReading({
    session: "ses_sd_desire",
    "self-disclosure": "Prioritizes zero-leak public packaging before any release step.",
    requests: badPayload.requests,
  })
  assert.equal(okRes.ok, true)
})

test("engine accepts clean non-overlapping four-ears readings and bare-command readings without facts", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS)

  // Bare imperative with facts intentionally omitted.
  await engine.recordPrompt({ session: "ses_bare", prompt: "Delete temp.txt." })
  const bareRes = await engine.recordReading({
    session: "ses_bare",
    requests: [
      {
        title: "Delete temp.txt",
        "requested-action": "Remove temp.txt from the worktree",
        "expected-result": "temp.txt no longer exists in git status or on disk",
      },
    ],
  })
  assert.equal(bareRes.ok, true)

  // Full four-ears reading with distinct per-ear signal and a valid attitude label in mood.
  await engine.recordPrompt({ session: "ses_clean", prompt: "Still broken! Fix the hook order cleanly." })
  const cleanRes = await engine.recordReading({
    session: "ses_clean",
    facts: "Rizzstructions currently dispatches before rattorney writes contract state.",
    "self-disclosure": "the developer insists on fixing root causes cleanly rather than tolerating recurring hook friction.",
    mood: [{ target: "recurring hook ordering failure", sentiment: "frustrated and emphatic" }],
    requests: [
      {
        title: "Order ide-adapter hooks cleanly",
        "requested-action": "Sort registered ide-adapter tools by explicit Tool.order and place rizzstructions after state publishers.",
        "expected-result": "Rizzstructions sees the newly recorded reading phase on Turn 1 in unit and live hook tests.",
        "higher-goal": "Guarantee turn-one four-ears guidance across every IDE without extra turns.",
      },
    ],
  })
  assert.equal(cleanRes.ok, true)
})
}
