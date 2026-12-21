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
  runInCheckout,
  runPreCommitHook,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import {
  addWorktree,
  git,
  makeUnpinnedStore,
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

test("offline global MCP server started outside the repo routes read, validate, and close to the hook checkout locker", async (t) => {
  const cacheDir = scratchDir(t)
  const repo = scratchRepo(t)
  const unrelatedDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  const sessionId = "ag-desktop-offline"
  const hookTool = createSessionContractTool({
    engine,
    store,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })

  // PreInvocation hook records the prompt inside the workspace repo's checkout locker.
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
  const promptRecord = await runInCheckout(repo, () => engine.governingRecord(sessionId))
  assert.ok(promptRecord, "hook created the prompt record in the workspace locker")

  // Before recording a reading, write_file is denied.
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
  const readRes = await runInCheckout(unrelatedDir, () =>
    callMcp(mcpDeps, "read_request", {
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
    }),
  )
  const readOutput = toolText(readRes)
  assert.ok(
    readOutput.includes(promptRecord.id),
    `read_request updated the existing hook record (${promptRecord.id}) instead of opening a duplicate: ${readOutput}`,
  )
  const inUnrelated = await runInCheckout(unrelatedDir, () => store.listMessagesBySession(sessionId))
  assert.equal(inUnrelated.length, 1, "shared outbox exposes the single session record without duplicating it")
  assert.equal(inUnrelated[0]?.id, promptRecord.id)

  // PreToolUse now sees state=working in the workspace locker and permits write_file.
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

  const updated = await runInCheckout(repo, () => engine.governingRecord(sessionId))
  const requestId = updated?.requests[0]?.id
  assert.ok(requestId)

  // validate_request from the unrelated-cwd MCP server binds commit approval for `repo`.
  const valRes = await runInCheckout(unrelatedDir, () =>
    callMcp(mcpDeps, "validate_request", {
      session: sessionId,
      request: requestId,
      verdict: "completed",
      "expected-result": "hello.txt exists and is committed",
      evidence: "hello.txt written and staged",
    }),
  )
  assert.match(toolText(valRes), /Commit approval bound for validated request/)
  const approval = await store.getApprovalToken(gitDir(repo), false)
  assert.equal(approval?.requestId, requestId)
  assert.deepEqual(approval?.paths, ["hello.txt"])

  const preCommit = await runInCheckout(repo, () =>
    runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: sessionId }),
  )
  assert.equal(preCommit.exitCode, 0, preCommit.stderr)

  // close_requests with only requestIds (no session) still locates the owning locker.
  const closeRes = await runInCheckout(unrelatedDir, () =>
    callMcp(mcpDeps, "close_requests", { requestIds: [requestId], kind: "accepted" }),
  )
  assert.match(toolText(closeRes), /1 request\(s\) concluded/)
  const openRes = await runInCheckout(unrelatedDir, () =>
    callMcp(mcpDeps, "list_open_requests", { session: sessionId }),
  )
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

test("offline global MCP server routes to the checkout holding the newest record when a session moves to a worktree", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-moved")
  const unrelatedDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const clock = { value: Date.now() }
  const store = makeUnpinnedStore(server.url, cacheDir, clock)
  await server.close()

  const engine = new RequestContractEngine(store)
  const sessionId = "ag-moved"

  await runInCheckout(primary, () =>
    engine.recordPrompt({ session: sessionId, prompt: "first prompt in primary", repo: primary }),
  )
  await new Promise((r) => setTimeout(r, 10))
  const wtPrompt = await runInCheckout(worktree, () =>
    engine.recordPrompt({ session: sessionId, prompt: "second prompt in worktree", repo: worktree }),
  )

  const mcpDeps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "antigravity",
    repoRoot: unrelatedDir,
    warn: () => {},
  }
  const readRes = await runInCheckout(unrelatedDir, () =>
    callMcp(mcpDeps, "read_request", { session: sessionId, chat: "no task - read-only" }),
  )
  assert.ok(toolText(readRes).includes(wtPrompt.id), "routed to the newer worktree record")

  const wtAfter = await runInCheckout(worktree, () => engine.governingRecord(sessionId))
  const primaryAfter = await runInCheckout(primary, () => engine.governingRecord(sessionId))
  assert.equal(wtAfter?.id, wtPrompt.id)
  assert.equal(wtAfter?.state, "working")
  assert.equal(primaryAfter?.id, wtPrompt.id)
  assert.equal(primaryAfter?.state, "working")
})

test("online global MCP server resolves the session record repo for Reqcoon prefix validation and requirement gate", async (t) => {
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

  // Hook records the prompt with the real workspace repo.
  await engine.recordPrompt({ session: sessionId, prompt: "Implement demo feature", repo })

  // Global MCP server was launched from an unrelated non-repo directory (e.g. ~/Downloads).
  const mcpDeps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "antigravity",
    repoRoot: unrelatedDir,
    warn: () => {},
  }

  // 1. Without a requirement search in the turn, the SRQ-RAT-187/188 gate must fire (not be bypassed).
  const gatedRes = await callMcp(mcpDeps, "read_request", {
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
  const gatedText = toolText(gatedRes)
  assert.doesNotMatch(
    gatedText,
    /belongs to no project/,
    `valid workspace prefix DEM must not be refused when MCP starts from unrelatedDir: ${gatedText}`,
  )
  assert.match(
    gatedText,
    /reqcoon search/,
    `requirement gate must enforce reqcoon search against session record repo: ${gatedText}`,
  )

  // 2. An invalid prefix for the workspace is refused with the workspace's registered prefix (DEM).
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
  assert.match(badPrefixText, /DEM/, `refusal names the workspace prefix DEM: ${badPrefixText}`)
})
