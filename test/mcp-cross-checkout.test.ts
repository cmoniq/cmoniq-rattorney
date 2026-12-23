/**
 * End-to-end verification of global stdio MCP servers (`rattorney mcp`) started from a
 * non-repo directory (such as a desktop IDE's process cwd) interacting with IDE hooks
 * running inside a workspace checkout or worktree.
 */

import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  createSessionContractTool,
  gitDir,
  handleRattorneyMcpRequest,
  runPreCommitHook,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import {
  addWorktree,
  git,
  makeSplitClient,
  scratchDir,
  scratchRepo,
  startBoard,
} from "./offline-fixtures.js"

function toolText(res: JsonRpcResponse | null): string {
  assert.ok(res, "MCP handler answered")
  assert.equal(res.error, undefined, `unexpected MCP error: ${JSON.stringify(res.error)}`)
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

async function callMcp(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<JsonRpcResponse | null> {
  return handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )
}

test("offline global MCP server started outside the repo reads, validates, and closes via local SQLite", async (t) => {
  const cacheDir = scratchDir(t)
  const repo = scratchRepo(t)
  const unrelatedDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  const sessionId = "ag-desktop-offline"
  const hookTool = createSessionContractTool({
    engine,
    store,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })

  await hookTool.handle({
    kind: "prompt",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
    ide: "antigravity",
    sessionId,
    prompt: "create hello.txt",
    cwd: repo,
  })
  const promptRecord = await engine.governingRecord(sessionId)
  assert.ok(promptRecord, "hook created the prompt record in local SQLite")

  const deniedBefore = await hookTool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId,
    tool: "write_file",
    path: join(repo, "hello.txt"),
    cwd: repo,
  })
  assert.equal(deniedBefore[0]?.kind, "refuse")

  // Simulate Antigravity Desktop spawning `rattorney mcp` from an unrelated non-repo cwd.
  const mcpDeps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "antigravity",
    repoRoot: unrelatedDir,
    warn: () => {},
  }
  const readRes = await callMcp(mcpDeps, "read_request", {
    session: sessionId,
    prompt: "create hello.txt",
    facts: "User wants hello.txt created.",
    requests: [
      {
        title: "Create hello.txt",
        "requested-action": "Write hello.txt in the repo",
        "expected-result": "hello.txt exists and is committed",
      },
    ],
  })
  const readOutput = toolText(readRes)
  assert.ok(
    readOutput.includes(promptRecord.id),
    `read_request updated the existing hook record (${promptRecord.id}): ${readOutput}`,
  )
  const messages = await store.listMessagesBySession(sessionId)
  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.id, promptRecord.id)

  const allowedAfter = await hookTool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId,
    tool: "write_file",
    path: join(repo, "hello.txt"),
    cwd: repo,
  })
  assert.deepEqual(allowedAfter, [])

  writeFileSync(join(repo, "hello.txt"), "hello\n", "utf8")
  git(repo, ["add", "hello.txt"])
  await hookTool.handle({
    kind: "tool.after",
    ide: "antigravity",
    sessionId,
    tool: "write_file",
    path: join(repo, "hello.txt"),
    result: "ok",
    cwd: repo,
  })

  const updated = await engine.governingRecord(sessionId)
  const requestId = updated?.requests[0]?.id
  assert.ok(requestId)

  // validate_request from the unrelated-cwd MCP server adopts record.repo and binds approval for `repo`.
  const valRes = await callMcp(mcpDeps, "validate_request", {
    session: sessionId,
    request: requestId,
    verdict: "completed",
    "expected-result": "hello.txt exists and is committed",
    evidence: "hello.txt written and staged",
  })
  assert.match(toolText(valRes), /Commit approval bound for validated request/)
  const approval = await store.getApprovalToken(gitDir(repo), false)
  assert.equal(approval?.requestId, requestId)
  assert.deepEqual(approval?.paths, ["hello.txt"])

  const preCommit = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: sessionId })
  assert.equal(preCommit.exitCode, 0, preCommit.stderr)

  const closeRes = await callMcp(mcpDeps, "close_requests", { requestIds: [requestId], kind: "accepted" })
  assert.match(toolText(closeRes), /1 request\(s\) concluded/)
  const openRes = await callMcp(mcpDeps, "list_open_requests", { session: sessionId })
  assert.match(toolText(openRes), /"open":\s*\[\]/)
})

test("online MCP validate_request prefers the session record's repo over a non-repo startup cwd", async (t) => {
  const repo = scratchRepo(t)
  const unrelatedDir = scratchDir(t)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const sessionId = "ag-desktop-online"

  await engine.recordPrompt({ session: sessionId, prompt: "add online.txt", repo })
  const reading = await engine.recordReading({
    session: sessionId,
    requests: [{ "requested-action": "add online.txt", "expected-result": "online.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  writeFileSync(join(repo, "online.txt"), "online\n", "utf8")
  git(repo, ["add", "online.txt"])
  await engine.recordWrittenPaths(sessionId, ["online.txt"])

  const mcpDeps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "antigravity",
    repoRoot: unrelatedDir,
    warn: () => {},
  }
  const valRes = await callMcp(mcpDeps, "validate_request", {
    session: sessionId,
    request: requestId,
    verdict: "completed",
    "expected-result": "online.txt exists",
    evidence: "online.txt written and staged",
  })
  assert.match(toolText(valRes), /Commit approval bound for validated request/)
  const approval = await store.getApprovalToken(gitDir(repo), false)
  assert.equal(approval?.requestId, requestId)
})

test("offline global MCP server sees the newest record after a session moves to a worktree", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-moved")
  const unrelatedDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  const sessionId = "ag-moved"

  await engine.recordPrompt({ session: sessionId, prompt: "first prompt in primary", repo: primary })
  await new Promise((r) => setTimeout(r, 10))
  const wtPrompt = await engine.recordPrompt({
    session: sessionId,
    prompt: "second prompt in worktree",
    repo: worktree,
  })

  const mcpDeps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "antigravity",
    repoRoot: unrelatedDir,
    warn: () => {},
  }
  const readRes = await callMcp(mcpDeps, "read_request", { session: sessionId, chat: "no task - read-only" })
  assert.ok(toolText(readRes).includes(wtPrompt.id), "routed to the newer worktree record")

  const after = await engine.governingRecord(sessionId)
  assert.equal(after?.id, wtPrompt.id)
  assert.equal(after?.state, "working")
})

test("online global MCP server resolves the session record repo for Reqcoon prefix validation", async (t) => {
  const repo = scratchRepo(t)
  const unrelatedDir = scratchDir(t)
  const projectsDir = join(repo, ".reqcoon", "projects")
  mkdirSync(projectsDir, { recursive: true })
  writeFileSync(
    join(projectsDir, "demo.json"),
    JSON.stringify({ system: { id: "demo", prefix: "DEM" } }),
    "utf8",
  )

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const sessionId = "ag-online-reqcoon"

  await engine.recordPrompt({ session: sessionId, prompt: "Implement demo feature", repo })

  const mcpDeps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "antigravity",
    repoRoot: unrelatedDir,
    warn: () => {},
  }

  const badPrefixRes = await callMcp(mcpDeps, "read_request", {
    session: sessionId,
    facts: "User wants the demo feature implemented.",
    requests: [
      {
        title: "Implement demo feature",
        "requested-action": "implement demo feature",
        "expected-result": "demo feature works",
        requirements: ["SRQ-ZZZ-001"],
      },
    ],
  })
  const badPrefixText = toolText(badPrefixRes)
  assert.match(badPrefixText, /DEM/)

  const validPrefixRes = await callMcp(mcpDeps, "read_request", {
    session: sessionId,
    facts: "User wants the demo feature implemented.",
    requests: [
      {
        title: "Implement demo feature",
        "requested-action": "implement demo feature",
        "expected-result": "demo feature works",
        requirements: ["SRQ-DEM-001"],
      },
    ],
  })
  const validPrefixText = toolText(validPrefixRes)
  assert.doesNotMatch(validPrefixText, /belongs to no project/)
  assert.match(validPrefixText, /The reading is on record/)
})
