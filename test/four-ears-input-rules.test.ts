/**
 * Input-specification enforcement for four-ears quality and anti-duplication rules (SRQ-RAT-143).
 *
 * Covers refusal of desire/filler mood sentiments, empty mood targets, filler self-disclosures,
 * and normalized cross-ear copy-paste across engine, CLI, and MCP interfaces.
 */
import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  handleRattorneyMcpRequest,
} from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"
import { TEST_PROJECTS } from "./projects.js"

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
