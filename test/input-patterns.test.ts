import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildJudgePrompt, compareQualityReports, evaluateReadingDeterministic, formatQualityReportText, handleRattorneyMcpRequest, MemoryStore, type MessageRecord, parseJudgeResponse, RATTORNEY_MCP_TOOLS, RequestContractEngine, summarizeQualityReport, WorkEngine } from "../src/index.js"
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
    facts: "Simon asks to fix the hook order.",
    "self-disclosure": "Simon wants to fix the hook order!",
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
  ])
  assert.match(duplicated.message, /duplicates/)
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
    "self-disclosure": "Simon insists on fixing root causes cleanly rather than tolerating recurring hook friction.",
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

// --- reading-quality.test.ts ---
{
function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "msg:2026-12-21T21-00-00-000Z:ses_eval",
    schemaVersion: 2,
    type: "message",
    session: "ses_eval",
    received: "2026-12-21T21:00:00.000Z",
    stamp: "2026-12-21T21-00-00-000Z",
    state: "working",
    prompt: "Please improve the hook ordering so turn 1 receives request-reading.",
    index: 1,
    origin: "user",
    ide: "antigravity",
    fields: { model: "claude-opus-4-6" },
    requests: [],
    updatedAt: "2026-12-21T21:00:00.000Z",
    ...overrides,
  }
}

test("evaluateReadingDeterministic flags cross-ear duplication, appeal-in-facts, and desire mood sentiments", () => {
  const duplicated = makeMessage({
    prompt: "Retire the blue active indicator color — this is still not good!!",
    message: {
      facts: "Simon asks to retire the blue active indicator color across the workflow UI.",
      "self-disclosure": "Simon wants to retire the blue active indicator color across the workflow UI.",
      mood: [{ target: "blue active indicator color", sentiment: "wants it retired" }],
    },
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          title: "Retire blue active color",
          "requested-action": "Retire the blue active indicator color across the workflow UI.",
          "expected-result": "Retire the blue active indicator color across the workflow UI.",
          "higher-goal": "Retire the blue active indicator color across the workflow UI.",
        },
      },
    ],
  })

  const scored = evaluateReadingDeterministic(duplicated)
  assert.equal(scored.issues.factsAppealLead, true)
  assert.ok(scored.issues.factsVsActionContainment >= 0.8)
  assert.ok(scored.issues.selfDisclosureVsFactsContainment >= 0.8)
  assert.ok(scored.issues.actionVsExpectedJaccard >= 0.8)
  assert.ok(scored.issues.higherGoalMaxJaccard >= 0.8)
  assert.deepEqual(scored.issues.invalidMoodSentiments, ["wants it retired"])
  assert.equal(scored.uniquenessScore, 0)
  assert.ok(scored.issues.flags.includes("appeal-in-facts"))
})

test("evaluateReadingDeterministic rewards genuinely distinct four-ears readings with 100/100 uniqueness", () => {
  const clean = makeMessage({
    prompt: "Still broken!! Fix the hook ordering cleanly — I will not tolerate flaky workarounds.",
    message: {
      facts: "Rizzstructions currently dispatches before rattorney writes contract state on prompt hooks.",
      "self-disclosure": "Simon insists on eliminating systemic root causes rather than tolerating recurring friction.",
      mood: [{ target: "recurring hook ordering failures", sentiment: "frustrated and emphatic" }],
    },
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          title: "Sort ide-adapter tools by dispatch order",
          "requested-action": "Add Tool.order sorting in ide-adapter and set rizzstructions order to 10.",
          "expected-result": "Unit tests and live Turn 1 prompt hooks deliver request-reading after rattorney records the message.",
          "higher-goal": "Ensure reliable first-turn four-ears guidance across every agentic IDE.",
        },
      },
    ],
  })

  const scored = evaluateReadingDeterministic(clean)
  assert.equal(scored.uniquenessScore, 100)
  assert.deepEqual(scored.issues.flags, [])
  assert.equal(scored.issues.missedToneCue, false)
  assert.equal(scored.issues.missedDisclosureCue, false)
})

test("evaluateReadingDeterministic detects program-origin leaks and missed cues", () => {
  const leaked = makeMessage({
    session: "ses_taskybara-t-966553-1797886187035",
    ide: "opencode",
    origin: "unknown",
    prompt: "Autonomous batch task t-966553: log the room plan.",
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          "requested-action": "Log room plan fields.",
          "expected-result": "Log line prints task_id and model.",
        },
      },
    ],
  })
  const leakScored = evaluateReadingDeterministic(leaked)
  assert.equal(leakScored.issues.programLeak, true)
  assert.equal(leakScored.issues.missedToneCue, false)

  const missed = makeMessage({
    prompt: "The workflow animation is fabulous!! I care about butter-smooth motion.",
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          "requested-action": "Refine the parcel entrance easing curve.",
          "expected-result": "Parcel transitions smoothly with zero flicker.",
        },
      },
    ],
  })
  const missedScored = evaluateReadingDeterministic(missed)
  assert.equal(missedScored.issues.missedToneCue, true)
  assert.equal(missedScored.issues.missedDisclosureCue, true)
})

test("buildJudgePrompt and parseJudgeResponse handle raw JSON, fenced JSON, and reject malformed outputs", () => {
  const prompt = buildJudgePrompt(makeMessage())
  assert.match(prompt, /earSeparation/)
  assert.match(prompt, /factsPurity/)
  assert.match(prompt, /duplicationVerdict/)

  const okFenced = parseJudgeResponse(
    '```json\n{"earSeparation":5,"factsPurity":4,"speakerAndMood":5,"appealClarity":5,"goalAndAmbiguity":4,"duplicationVerdict":"distinct","rationale":"Every ear captures distinct signal."}\n```',
  )
  assert.equal(okFenced.ok, true)
  if (okFenced.ok) {
    assert.equal(okFenced.score.average, 4.6)
    assert.equal(okFenced.score.duplicationVerdict, "distinct")
  }

  const badRange = parseJudgeResponse(
    '{"earSeparation":6,"factsPurity":4,"speakerAndMood":5,"appealClarity":5,"goalAndAmbiguity":4,"duplicationVerdict":"distinct","rationale":"Out of range."}',
  )
  assert.equal(badRange.ok, false)

  const badText = parseJudgeResponse("Not JSON at all")
  assert.equal(badText.ok, false)
})

test("summarizeQualityReport, compareQualityReports, and formatQualityReportText produce structured deltas", () => {
  const weak = evaluateReadingDeterministic(
    makeMessage({
      ide: "claude-code",
      message: { facts: "Simon asks to fix the timeout." },
      requests: [{ id: "r1", state: "open", reading: { "requested-action": "Fix the timeout.", "expected-result": "Timeout is 30s." } }],
    }),
  )
  const strong = evaluateReadingDeterministic(
    makeMessage({
      ide: "antigravity",
      message: {
        facts: "HTTP requests time out after 5s in staging.",
        "self-disclosure": "Simon prioritizes predictable latency over aggressive retries.",
      },
      requests: [
        {
          id: "r2",
          state: "open",
          reading: {
            "requested-action": "Raise the HTTP client timeout to 30s.",
            "expected-result": "Staging integration test completes with zero 504 errors.",
          },
        },
      ],
    }),
  )

  const baseline = summarizeQualityReport([weak], "2026-12-21T10:00:00Z")
  const current = summarizeQualityReport([strong], "2026-12-22T10:00:00Z")
  const delta = compareQualityReports(baseline, current)

  assert.ok(delta.deltaAvgUniqueness > 0)
  assert.equal(delta.deltaFactsAppealLeadRate, -100)
  const text = formatQualityReportText(current, delta)
  assert.match(text, /Four-Ears Quality Report/)
  assert.match(text, /Delta vs baseline/)
  assert.match(text, /antigravity/)
})
}
