import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { createClaudeCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool, MemoryStore, RequestContractEngine } from "../src/index.js"

/**
 * The user answers a question by running a command with the `!` prefix of Claude Code.
 *
 * The command is on record like a typed message (SRQ-RAT-176). The agent still says in its
 * reading which question the command answers, because a command can be unrelated.
 */

const SESSION = "ses_shell_command"
const COMMAND_PROMPT_ID = "prompt-of-the-command"
const QUESTION = "Will you copy the file into place?"

/** A session of Claude Code that waits for the answer to a question of the agent. */
async function sessionWithQuestion(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-shell-command-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transcript = join(dir, "session.jsonl")
  writeFileSync(transcript, "")
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const focusEnv = { ...process.env, CMONIQ_TOOLS_FILE: join(dir, "no-registry.json") }
  const tool = createSessionContractTool({ engine, store, defaultCwd: dir, focusEnv, publishContract: async () => {} })
  const send = async (payload: Record<string, unknown>) =>
    await runHook({
      adapter: createClaudeCodeAdapter(),
      tools: [tool],
      env: focusEnv,
      payload: { session_id: SESSION, transcript_path: transcript, cwd: dir, ...payload },
    })
  const callTool = async (name: string, input: Record<string, unknown>, promptId = COMMAND_PROMPT_ID) =>
    (await send({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, prompt_id: promptId })).stdout
  const write = async () => await callTool("Write", { file_path: join(dir, "a.txt"), content: "a" })

  await send({ hook_event_name: "UserPromptSubmit", prompt: "Update the page.", prompt_id: "typed" })
  const read = await engine.recordReading({
    session: SESSION,
    requests: [{
      "requested-action": "update the page",
      "expected-result": "the page is updated",
      ambiguity: { text: "who copies the file", verdict: "blocking" },
    }],
  })
  const requestId = read.raisedIds![0]
  await engine.recordQuestion({ session: SESSION, requestId, question: QUESTION })

  /** The user runs a command: Claude Code writes it into the transcript and calls no hook. */
  const runCommand = (command: string): void =>
    writeFileSync(transcript, JSON.stringify({
      type: "user", isSidechain: false, promptId: COMMAND_PROMPT_ID,
      message: { role: "user", content: `<bash-input>${command}</bash-input>` },
    }) + "\n")
  return { engine, requestId, callTool, write, runCommand }
}

test("SRQ-RAT-176: a command of the user is a message, and the next reading closes the open question", async (t) => {
  const { engine, requestId, callTool, write, runCommand } = await sessionWithQuestion(t)
  assert.match(await write(), /await the user's answer/)

  runCommand("cp new.html index.html")
  await callTool("mcp__rattorney__read_request", {})
  const records = await engine.viewSession(SESSION)
  assert.equal(records.length, 2, "the command is on record before the reading is recorded")
  assert.equal(records[1].prompt, "! cp new.html index.html")
  assert.equal(records[1].origin, "user")
  assert.equal(records[1].fields?.promptId, COMMAND_PROMPT_ID)

  const read = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "go on with the page", "expected-result": "the page is updated", continues: requestId }],
    decisions: [{ request: requestId, kind: "superseded" }],
  })
  assert.equal(read.ok, true, read.message)
  assert.equal((await engine.viewSession(SESSION))[0].requests[0].awaiting, undefined)
  assert.equal(await write(), "", "the write passes after the reading")
  assert.equal((await engine.viewSession(SESSION)).length, 2, "every later tool call leaves the record alone")
})

test("SRQ-RAT-176: an unrelated command of the user answers no question by itself", async (t) => {
  const { engine, callTool, write, runCommand } = await sessionWithQuestion(t)
  runCommand("git status")
  assert.match(await write(), /reading of .* is missing/i, "the agent has to read the command first")

  await callTool("mcp__rattorney__read_request", {})
  await engine.recordReading({ session: SESSION, chat: "no task - the user looked at the state" })
  const [first] = await engine.viewSession(SESSION)
  assert.deepEqual(first.requests[0].awaiting, [QUESTION])
  assert.equal(first.requests[0].decision, undefined)
})

test("SRQ-RAT-176: a typed message is not recorded a second time", async (t) => {
  const { engine, callTool, runCommand } = await sessionWithQuestion(t)
  runCommand("git status")
  await callTool("Read", { file_path: "a.txt" }, "typed")
  assert.equal((await engine.viewSession(SESSION)).length, 1)
})
