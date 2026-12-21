import test from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOpenCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

/**
 * The session of an OpenCode session, as the IDE sees it.
 *
 * The session id is known to the plugin that runs in the IDE, and the plugin records the
 * message of Simon in the store. The MCP server is another process: it learns the session of
 * the call from the workspace it runs in - the records of the checkout it works in.
 */
const OPENCODE_SESSION = "ses_opencode_1"

function makeMcpDeps(store: MemoryStore, repoRoot: string): RattorneyMcpDeps {
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_default",
    repoRoot,
    warn: () => {},
  }
}

async function callMcp(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

/** The reading of a message: the tool that records it. */
const READING = {
  facts: "Simon wants the notes.",
  requests: [{ title: "Notes", "requested-action": "write notes.md", "expected-result": "notes.md exists" }],
}

test("an MCP call of an OpenCode session lands in the record of that session", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-mcp-session-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // The hook of the contract runs in the plugin of the IDE: it records the message of
  // Simon in the workspace of the session.
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: tmp,
    publishContract: async () => {},
  })

  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: tmp },
  )
  await runHook({
    adapter,
    tools: [hook],
    payload: {
      kind: "prompt",
      payload: { sessionID: OPENCODE_SESSION, prompt: { text: "Simon wants the notes." } },
    },
  })

  // The MCP server runs in the workspace of the session and is asked for a reading
  // without a session: the call has to land in the session that is talking.
  const deps = makeMcpDeps(store, tmp)
  const text = await callMcp(deps, "read_request", { ...READING, prompt: "Simon wants the notes." })
  assert.match(text, /reading is on record/)

  const records = await engine.viewSession(OPENCODE_SESSION)
  assert.equal(records.length, 1)
  assert.equal(records[0].requests.length, 1)
  assert.equal(records[0].requests[0].reading?.["requested-action"], "write notes.md")

  const other = await engine.viewSession("ses_default")
  assert.equal(other.length, 0, "the reading did not land in the fallback session")
})

test("the session of the call wins over the workspace the server runs in", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-mcp-session-arg-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps = makeMcpDeps(store, tmp)

  await callMcp(deps, "read_request", { ...READING, session: "ses_named", prompt: "Simon wants the notes." })

  assert.equal((await engine.viewSession("ses_named")).length, 1)
  assert.equal((await engine.viewSession("ses_default")).length, 0)
})

test("the environment names the session when the call names none", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-mcp-session-env-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps = makeMcpDeps(store, tmp)

  const previous = process.env.RATTORNEY_SESSION_ID
  process.env.RATTORNEY_SESSION_ID = "ses_from_env"
  try {
    await callMcp(deps, "read_request", { ...READING, prompt: "Simon wants the notes." })
  } finally {
    if (previous === undefined) delete process.env.RATTORNEY_SESSION_ID
    else process.env.RATTORNEY_SESSION_ID = previous
  }

  assert.equal((await engine.viewSession("ses_from_env")).length, 1)
  assert.equal((await engine.viewSession("ses_default")).length, 0)
})

test("a Codex thread records its own reading even when another session wrote last", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-codex-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const deps = makeMcpDeps(new MemoryStore(), tmp)
  await deps.engine.recordPrompt({ session: "thread-a", prompt: "Write notes", repo: tmp })
  await deps.engine.recordPrompt({ session: "thread-b", prompt: "Other chat", repo: tmp })
  process.env.CODEX_THREAD_ID = "thread-a"
  try {
    await callMcp(deps, "read_request", READING)
    assert.equal((await deps.engine.viewSession("thread-a"))[0].requests.length, 1)
    assert.equal((await deps.engine.viewSession("thread-b"))[0].requests.length, 0)
    await callMcp(deps, "read_request", { ...READING, session: "thread-b" })
    assert.equal((await deps.engine.viewSession("thread-b"))[0].requests.length, 1)
  } finally {
    delete process.env.CODEX_THREAD_ID
  }
})

test("a shared MCP server requires a session for request writes before selecting a checkout", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-shared-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const deps = { ...makeMcpDeps(new MemoryStore(), tmp), requireSession: true }
  await deps.engine.recordPrompt({ session: "other", prompt: "Other chat", repo: tmp })
  const list = await handleRattorneyMcpRequest({ id: 1, method: "tools/list" }, deps)
  const { tools } = list?.result as { tools: { name: string; inputSchema: { required: string[] } }[] }
  for (const name of ["read_request", "clarify_request", "validate_request", "close_requests"]) {
    const reply = await handleRattorneyMcpRequest({
      id: 2, method: "tools/call", params: { name, arguments: { ...READING, session: " " } },
    }, deps)
    assert.equal(reply?.error?.code, -32602)
    assert.ok(tools.find(tool => tool.name === name)?.inputSchema.required.includes("session"))
  }
  assert.equal((await deps.engine.viewSession("other"))[0].requests.length, 0)
  assert.match(await callMcp(deps, "read_request", { ...READING, session: "other" }), /reading is on record/)
})

test("rattorney mcp honors --require-session as its first argument over stdio", () => {
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))
  const input = JSON.stringify({ id: 1, method: "tools/call", params: { name: "read_request", arguments: READING } })
  const output = execFileSync(process.execPath, [cli, "mcp", "--require-session"], {
    env: { ...process.env, RATTORNEY_STORE: "memory" }, input: input + "\n", encoding: "utf8",
  })
  assert.equal(JSON.parse(output).error?.code, -32602)
})

test("a shared MCP server requires a session for the reads of a session too", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-shared-read-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const deps = { ...makeMcpDeps(new MemoryStore(), tmp), requireSession: true }
  await deps.engine.recordPrompt({ session: "other", prompt: "Other chat", repo: tmp })

  // A read without a session falls back to the chat that wrote last - another one.
  for (const name of ["list_session_requests", "list_open_requests"]) {
    const reply = await handleRattorneyMcpRequest({
      id: 2, method: "tools/call", params: { name, arguments: { session: " " } },
    }, deps)
    assert.equal(reply?.error?.code, -32602, name)
  }

  const list = await handleRattorneyMcpRequest({ id: 3, method: "tools/list" }, deps)
  const { tools } = list?.result as { tools: { name: string; inputSchema: { required: string[] } }[] }
  for (const name of ["list_session_requests", "list_open_requests"]) {
    assert.ok(tools.find(tool => tool.name === name)?.inputSchema.required.includes("session"), name)
  }

  // The read with a session stays with that session.
  assert.match(await callMcp(deps, "list_session_requests", { session: "other" }), /Other chat/)
})

/** Run a git command in a directory. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

test("the approval of a moved session binds to the checkout that holds its branch", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-moved-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo)
  git(repo, ["init", "-b", "main"])
  git(repo, ["config", "user.name", "Test User"])
  git(repo, ["config", "user.email", "test@localhost"])
  // The global core.hooksPath would refuse the commits of the scratch repo.
  git(repo, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "# initial\n", "utf8")
  git(repo, ["add", "README.md"])
  git(repo, ["commit", "-m", "initial"])

  const session = "ses_moved"
  // The worktree the session left behind when it moved to another checkout.
  const oldWorktree = join(root, "repo.a-old")
  git(repo, ["worktree", "add", "-b", "old/branch", oldWorktree])
  // The checkout the session works in now.
  const currentWorktree = join(root, "repo.moved")
  git(repo, ["worktree", "add", "-b", "session/moved", currentWorktree])
  for (const worktree of [oldWorktree, currentWorktree]) {
    const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]).trim()
    writeFileSync(join(gitDir, "rattorney-session"), `${session}\n`, "utf8")
  }
  // The work of the session lies in the checkout it works in now.
  writeFileSync(join(currentWorktree, "notes.md"), "the work of the session\n", "utf8")

  const deps = { ...makeMcpDeps(new MemoryStore(), repo), requireSession: true }
  await deps.engine.recordPrompt({ session, prompt: "Simon wants the notes.", repo })
  await deps.engine.recordWrittenPaths(session, ["notes.md"])
  await callMcp(deps, "read_request", { ...READING, session, prompt: "Simon wants the notes." })
  const requestId = (await deps.engine.viewSession(session))[0].requests[0].id

  const text = await callMcp(deps, "validate_request", {
    session, request: requestId, verdict: "completed",
    "expected-result": "notes.md exists", evidence: "the file is there",
  })
  assert.match(text, /Commit approval bound/)

  const validation = (await deps.engine.viewSession(session))[0].requests[0].validation
  assert.deepEqual(validation?.validatedPaths, ["notes.md"])
})
