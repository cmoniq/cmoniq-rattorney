import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  createWorkHttpClient,
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  resolveWorkTokenConfig,
  runCli,
  startRattorneyHttpServer,
  WorkEngine,
  type RattorneyHttpServer,
  type RattorneyMcpDeps,
} from "../src/index.js"

const FULL_KEY = "full-key-work-client-test-01"
const COMMIT_SHA_40 = "0123456789abcdef0123456789abcdef01234567"
const SHA256_A = "1".repeat(64)
const CLI_ENTRY = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))

const TEST_CATALOG = {
  focusProfiles: {
    "batch-implement": ["domain:general-development"],
    "verify-and-test": ["domain:testing-and-reliability"],
  },
  abilities: ["domain:general-development", "domain:testing-and-reliability"],
}

function makeTempGitRepo(): { dir: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-work-client-git-"))
  const git = (args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim()
  git(["init", "-b", "main"])
  git(["config", "user.email", "test@localhost"])
  git(["config", "user.name", "Test User"])
  writeFileSync(join(dir, "sample.txt"), "hello\n", "utf8")
  git(["add", "sample.txt"])
  git(["commit", "-m", "initial commit"])
  return { dir, headSha: git(["rev-parse", "HEAD"]) }
}

async function captureCli(
  argv: string[],
  envPatch: Record<string, string | undefined>,
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const savedEnv = new Map<string, string | undefined>()
  for (const [k, v] of Object.entries(envPatch)) {
    savedEnv.set(k, process.env[k])
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const savedCwd = process.cwd()
  if (cwd) process.chdir(cwd)
  let stdout = ""
  let stderr = ""
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stderr.write
  try {
    const code = await runCli(argv)
    return { code, stdout, stderr }
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
    if (cwd) process.chdir(savedCwd)
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

async function mintWorkToken(server: RattorneyHttpServer, taskId: string, sessionId: string, attempt: number): Promise<string> {
  const res = await fetch(`${server.url}/work/tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${FULL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ taskId, sessionId, attempt }),
  })
  assert.equal(res.status, 201)
  const body = (await res.json()) as { token: string }
  return body.token
}

test("resolveWorkTokenConfig returns undefined when unset and throws when URL is missing", () => {
  assert.equal(resolveWorkTokenConfig({}), undefined)
  assert.throws(
    () => resolveWorkTokenConfig({ RATTORNEY_WORK_TOKEN: "tok-1" }),
    /RATTORNEY_REMOTE_URL/,
  )
  assert.deepEqual(
    resolveWorkTokenConfig({ RATTORNEY_WORK_TOKEN: "tok-1", RATTORNEY_REMOTE_URL: "http://127.0.0.1:8787/" }),
    { url: "http://127.0.0.1:8787", token: "tok-1" },
  )
  assert.deepEqual(
    resolveWorkTokenConfig({ RATTORNEY_WORK_TOKEN: "tok-1" }, "http://127.0.0.1:9000/"),
    { url: "http://127.0.0.1:9000", token: "tok-1" },
  )
})

test("CLI under RATTORNEY_WORK_TOKEN routes show/verify/focus-step/note to /work/* and fails closed on disallowed actions", async (t) => {
  const repo = makeTempGitRepo()
  t.after(() => rmSync(repo.dir, { recursive: true, force: true }))
  const isolatedConfigDir = mkdtempSync(join(tmpdir(), "rattorney-work-cfg-"))
  t.after(() => rmSync(isolatedConfigDir, { recursive: true, force: true }))

  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-29T10:00:00.000Z") }
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => TEST_CATALOG,
    publishFocus: async () => {},
  })

  const bound = (
    await work.createTask({
      project: "rattorney",
      title: "Coding container work task",
      body: "Implement work-token client support.",
      verification: [
        { check: "Explicit revision check passes", status: "pending" },
        { check: "Auto HEAD revision check passes", status: "pending" },
      ],
      taskFocus: [
        { label: "Implement", profile: "batch-implement" },
        { label: "Verify", profile: "verify-and-test" },
      ],
      now: clock.now,
    })
  ).value!
  const other = (
    await work.createTask({
      project: "rattorney",
      title: "Unrelated board task",
      now: clock.now,
    })
  ).value!

  const claimRes = await work.claimTask({
    taskId: bound.id,
    sessionId: "ses_iso_cli",
    branch: "session/ses_iso_cli",
    worktree: "/nonexistent/remote-coding/wt",
    leaseMs: 30 * 60_000,
    now: clock.now,
  })
  assert.equal(claimRes.ok, true)
  await work.updateTask(
    bound.id,
    {
      delivery: {
        next: "verify",
        branch: "session/ses_iso_cli",
        worktree: "/nonexistent/remote-coding/wt",
        headSha: repo.headSha,
      },
    },
    { sessionId: "ses_iso_cli", attempt: 1, now: clock.now },
  )

  const boundShort = deriveShortTaskId(bound.id)
  const otherShort = deriveShortTaskId(other.id)
  const server = await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    host: "127.0.0.1",
    port: 0,
    now: () => clock.now,
    focusOptions: {
      readCatalog: () => TEST_CATALOG,
      publishFocus: async () => {},
    },
  })
  t.after(() => server.close())

  const workToken = await mintWorkToken(server, boundShort, "ses_iso_cli", 1)
  // Match taskybara's isolated-coding-server env: both RATTORNEY_WORK_TOKEN and RATTORNEY_API_TOKEN set to workToken.
  const workEnv = {
    RATTORNEY_CONFIG_DIR: isolatedConfigDir,
    RATTORNEY_REMOTE_URL: server.url,
    RATTORNEY_WORK_TOKEN: workToken,
    RATTORNEY_API_TOKEN: workToken,
    RATTORNEY_STORE_BACKEND: undefined,
  }

  // 1. task show (JSON + Markdown)
  const showJson = await captureCli(["task", "show", boundShort], workEnv, repo.dir)
  assert.equal(showJson.code, 0, showJson.stderr)
  assert.match(showJson.stdout, new RegExp(bound.id))
  assert.match(showJson.stdout, /Coding container work task/)

  const showMd = await captureCli(["task", "show", boundShort, "--md"], workEnv, repo.dir)
  assert.equal(showMd.code, 0, showMd.stderr)
  assert.match(showMd.stdout, /# Coding container work task/)
  assert.match(showMd.stdout, /Explicit revision check passes/)

  // 2. task verify with explicit --revision
  const verifyExplicit = await captureCli(
    ["task", "verify", boundShort, "--index", "1", "--status", "passed", "--comment", "explicit ok", "--revision", COMMIT_SHA_40],
    workEnv,
    repo.dir,
  )
  assert.equal(verifyExplicit.code, 0, verifyExplicit.stderr)

  // 3. task verify without --revision auto-resolves local git HEAD SHA!
  const verifyAuto = await captureCli(
    ["task", "verify", boundShort, "--index", "2", "--status", "passed", "--comment", "auto head ok"],
    workEnv,
    repo.dir,
  )
  assert.equal(verifyAuto.code, 0, verifyAuto.stderr)

  // 4. task focus-step conclude & skip
  const step1 = await captureCli(
    ["task", "focus-step", boundShort, "--action", "conclude", "--step", "1", "--evidence", "implemented"],
    workEnv,
    repo.dir,
  )
  assert.equal(step1.code, 0, step1.stderr)
  const step2 = await captureCli(
    ["task", "focus-step", boundShort, "--action", "skip", "--step", "2", "--reason", "covered in step 1"],
    workEnv,
    repo.dir,
  )
  assert.equal(step2.code, 0, step2.stderr)

  // 5. task note (non-decision)
  const noteRes = await captureCli(
    ["task", "note", boundShort, "--kind", "handoff", "--text", "Ready to land from isolated clone"],
    workEnv,
    repo.dir,
  )
  assert.equal(noteRes.code, 0, noteRes.stderr)

  // Verify persisted state in server store
  const stored = (await store.getTask(bound.id))?.value
  assert.ok(stored)
  assert.equal(stored.verification[0].status, "passed")
  assert.equal(stored.verification[0].revision, COMMIT_SHA_40)
  assert.equal(stored.verification[1].status, "passed")
  assert.equal(stored.verification[1].revision, repo.headSha)
  assert.equal(stored.taskFocus?.[0].status, "completed")
  assert.equal(stored.taskFocus?.[1].status, "skipped")
  assert.equal(stored.notes.length, 1)
  assert.equal(stored.notes[0].kind, "handoff")

  // 6. Fail-closed refusals on disallowed subcommands, decision notes, other tasks, missing URL, and revoked tokens
  const refusedCases: Array<{ label: string; argv: string[]; env?: Record<string, string | undefined> }> = [
    { label: "task show --diff", argv: ["task", "show", boundShort, "--diff", "--since", "2026-12-29T00:00:00Z"] },
    { label: "task list", argv: ["task", "list"] },
    { label: "task close", argv: ["task", "close", boundShort] },
    { label: "task update", argv: ["task", "update", boundShort, "--status", "blocked"] },
    { label: "task note decision", argv: ["task", "note", boundShort, "--kind", "decision", "--text", "forged", "--approval-id", "a1", "--content-hash", SHA256_A] },
    { label: "incident list", argv: ["incident", "list"] },
    { label: "memory list", argv: ["memory", "list"] },
    { label: "other task show (403)", argv: ["task", "show", otherShort] },
    {
      label: "missing RATTORNEY_REMOTE_URL",
      argv: ["task", "show", boundShort],
      env: { ...workEnv, RATTORNEY_REMOTE_URL: undefined },
    },
  ]
  for (const c of refusedCases) {
    const res = await captureCli(c.argv, c.env ?? workEnv, repo.dir)
    assert.equal(res.code, 1, `${c.label} must exit 1`)
    assert.ok(!res.stderr.includes(workToken), `${c.label} must never leak the work token`)
  }

  // 7. Releasing the claim revokes the work token immediately (401 -> exit 1)
  await work.releaseTask({ taskId: bound.id, sessionId: "ses_iso_cli", now: clock.now })
  const afterRelease = await captureCli(["task", "show", boundShort], workEnv, repo.dir)
  assert.equal(afterRelease.code, 1)
  assert.match(afterRelease.stderr, /401 unauthorized/i)
})

test("MCP under workClient exposes only get_task and narrowed update_task, routes to /work/*, and fails closed on disallowed calls", async (t) => {
  const repo = makeTempGitRepo()
  t.after(() => rmSync(repo.dir, { recursive: true, force: true }))

  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-29T10:30:00.000Z") }
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => TEST_CATALOG,
    publishFocus: async () => {},
  })
  const bound = (
    await work.createTask({
      project: "rattorney",
      title: "MCP work token task",
      verification: [{ check: "Unit suite green", status: "pending" }],
      taskFocus: [{ label: "Implement", profile: "batch-implement" }],
      now: clock.now,
    })
  ).value!
  const other = (await work.createTask({ project: "rattorney", title: "Other MCP task", now: clock.now })).value!
  await work.claimTask({
    taskId: bound.id,
    sessionId: "ses_iso_mcp",
    leaseMs: 30 * 60_000,
    now: clock.now,
  })
  const boundShort = deriveShortTaskId(bound.id)
  const otherShort = deriveShortTaskId(other.id)

  const server = await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    host: "127.0.0.1",
    port: 0,
    now: () => clock.now,
    focusOptions: {
      readCatalog: () => TEST_CATALOG,
      publishFocus: async () => {},
    },
  })
  t.after(() => server.close())

  const workToken = await mintWorkToken(server, boundShort, "ses_iso_mcp", 1)
  const clientStore = new MemoryStore()
  const clientWork = new WorkEngine(clientStore)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(clientStore, clientWork),
    store: clientStore,
    work: clientWork,
    workClient: createWorkHttpClient({ url: server.url, token: workToken }),
    defaultSession: "ses_iso_mcp",
    repoRoot: repo.dir,
  }

  // 1. tools/list exposes ONLY get_task and narrowed update_task
  const listed = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  const tools = ((listed?.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> })?.tools ?? [])
  assert.deepEqual(tools.map((tool) => tool.name), ["get_task", "update_task"])
  assert.deepEqual(
    Object.keys(tools[1].inputSchema.properties).sort(),
    ["focusStep", "id", "note", "session", "verification"],
  )

  // 2. get_task succeeds on bound task, refuses diff/since and other task
  const got = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_task", arguments: { id: boundShort } } },
    deps,
  )
  assert.equal(got?.error, undefined)
  const gotText = ((got?.result as { content: Array<{ text: string }> }).content[0] ?? { text: "" }).text
  assert.match(gotText, /MCP work token task/)

  const gotDiff = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_task", arguments: { id: boundShort, diff: true, since: "2026-12-29T00:00:00Z" } } },
    deps,
  )
  assert.equal(gotDiff?.error?.code, -32602)

  const gotOther = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_task", arguments: { id: otherShort } } },
    deps,
  )
  assert.equal(gotOther?.error?.code, -32002)

  // 3. update_task succeeds for verification (auto HEAD revision) + focusStep + note
  const updated = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "update_task",
        arguments: {
          id: boundShort,
          verification: { index: 1, status: "passed", comment: "mcp verified" },
          focusStep: { action: "conclude", step: 1, evidence: "done via mcp" },
          note: { kind: "info", text: "Recorded through work-token MCP" },
        },
      },
    },
    deps,
  )
  assert.equal(updated?.error, undefined)
  const persisted = (await store.getTask(bound.id))?.value
  assert.equal(persisted?.verification[0].status, "passed")
  assert.equal(persisted?.verification[0].revision, repo.headSha)
  assert.equal(persisted?.taskFocus?.[0].status, "completed")
  assert.equal(persisted?.notes[0]?.text, "Recorded through work-token MCP")

  // 4. Disallowed tools & disallowed update_task fields fail closed with JSON-RPC errors (not fail-open)
  for (const call of [
    { name: "list_tasks", arguments: {} },
    { name: "close_task", arguments: { id: boundShort } },
    { name: "read_request", arguments: {} },
    { name: "update_task", arguments: { id: boundShort, status: "blocked" } },
    { name: "update_task", arguments: { id: boundShort, verification: { index: 1, newCheck: "renamed" } } },
    { name: "update_task", arguments: { id: boundShort, note: { kind: "decision", text: "forged" } } },
  ]) {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: call },
      deps,
    )
    assert.ok(res?.error, `${call.name} with ${JSON.stringify(call.arguments)} must return JSON-RPC error`)
  }

  // 5. Live stdio `rattorney mcp` subprocess with RATTORNEY_WORK_TOKEN works end-to-end without touching /store/*
  const isolatedConfigDir = mkdtempSync(join(tmpdir(), "rattorney-work-mcp-cfg-"))
  t.after(() => rmSync(isolatedConfigDir, { recursive: true, force: true }))
  const child = spawn(process.execPath, [CLI_ENTRY, "mcp", "--repo", repo.dir], {
    cwd: repo.dir,
    env: {
      ...process.env,
      RATTORNEY_CONFIG_DIR: isolatedConfigDir,
      RATTORNEY_REMOTE_URL: server.url,
      RATTORNEY_WORK_TOKEN: workToken,
      RATTORNEY_API_TOKEN: workToken,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  t.after(() => {
    if (!child.killed) child.kill("SIGTERM")
  })
  const lines: string[] = []
  let buffer = ""
  const waitForCount = (count: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} MCP responses (got ${lines.length})`)), 10_000)
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8")
        let idx = buffer.indexOf("\n")
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) lines.push(line)
          idx = buffer.indexOf("\n")
        }
        if (lines.length >= count) {
          clearTimeout(timer)
          child.stdout.off("data", onData)
          resolve()
        }
      }
      child.stdout.on("data", onData)
      if (lines.length >= count) {
        clearTimeout(timer)
        child.stdout.off("data", onData)
        resolve()
      }
    })

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_task", arguments: { id: boundShort } } })}\n`)
  await waitForCount(3)
  child.stdin.end()

  const listResp = JSON.parse(lines[1]) as { result: { tools: Array<{ name: string }> } }
  assert.deepEqual(listResp.result.tools.map((tool) => tool.name), ["get_task", "update_task"])
  const getResp = JSON.parse(lines[2]) as { result?: { content: Array<{ text: string }> }; error?: unknown }
  assert.equal(getResp.error, undefined)
  assert.match(getResp.result?.content[0]?.text ?? "", /MCP work token task/)
})
