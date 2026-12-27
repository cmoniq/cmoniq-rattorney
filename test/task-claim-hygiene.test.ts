import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  type JsonRpcResponse,
  MemoryStore,
  type RattorneyMcpDeps,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

const SESSION_ENV_VARS = [
  "RATTORNEY_SESSION_ID",
  "OPENCODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CODEX_THREAD_ID",
] as const

function withCleanSessionEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const key of SESSION_ENV_VARS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  return fn().finally(() => {
    for (const key of SESSION_ENV_VARS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
}

function makeDisciplineRepo(t: test.TestContext): { repo: string; git: (args: string[], cwd?: string) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-claim-hygiene-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "hygiene@test"])
  git(["config", "user.name", "Hygiene Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(join(repo, ".rattorney", "worktree.json"), JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }))
  writeFileSync(join(repo, "README.md"), "hello\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  return { repo, git }
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse | null
  assert.ok(res)
  const result = res.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ""
}

test("CLI task claim/renew/release resolve session via ide-adapter and refuse literal 'cli' fallback", async (t) => {
  const { repo, git } = makeDisciplineRepo(t)
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({ title: "Session resolution task", project: "rattorney" })
  assert.ok(created.ok && created.value)
  const taskId = created.value.id

  const beforeCwd = process.cwd()
  t.after(() => process.chdir(beforeCwd))

  await withCleanSessionEnv(async () => {
    // 1. On primary checkout (main) with no env vars and no --session: claim/renew/release refuse instead of using "cli".
    process.chdir(repo)
    const claimRefused = await runCliCapture(["task", "claim", taskId], store)
    assert.equal(claimRefused.code, 2, "claim without resolvable session must refuse with exit 2")
    assert.match(claimRefused.err, /--session/)
    assert.equal((await store.getTask(taskId))?.value.claim, undefined, "no 'cli' claim written")

    const renewRefused = await runCliCapture(["task", "renew", taskId], store)
    assert.equal(renewRefused.code, 2, "renew without resolvable session must refuse with exit 2")
    assert.match(renewRefused.err, /--session/)

    const releaseRefused = await runCliCapture(["task", "release", taskId], store)
    assert.equal(releaseRefused.code, 2, "release without --force or session must refuse with exit 2")
    assert.match(releaseRefused.err, /--session/)

    // 2. Inside a rattorney session worktree (ses_wt_resolve -> branch session/wt_resolve), claim resolves exact session ID.
    const wt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_wt_resolve" })
    process.chdir(wt.path)
    const claimed = await runCliCapture(["task", "claim", taskId], store)
    assert.equal(claimed.code, 0, claimed.err)
    const claimedTask = (await store.getTask(taskId))?.value
    assert.equal(claimedTask?.claim?.sessionId, "ses_wt_resolve")

    // 3. Operator --force release still works from main without --session.
    process.chdir(repo)
    const forced = await runCliCapture(["task", "release", taskId, "--force"], store)
    assert.equal(forced.code, 0, forced.err)

    // 4. Plain session/<slug> git worktree without rattorney-session file resolves <slug> via resolveCommandSession().
    const plainWt = join(repo, ".worktrees", "plain-slug-99")
    git(["worktree", "add", "-q", "-b", "session/plain-slug-99", plainWt])
    process.chdir(plainWt)
    const claimedPlain = await runCliCapture(["task", "claim", taskId], store)
    assert.equal(claimedPlain.code, 0, claimedPlain.err)
    assert.equal((await store.getTask(taskId))?.value.claim?.sessionId, "plain-slug-99")
  })
})

test("MCP claim_task and CLI task claim auto-fill worktree and branch from the session worktree", async (t) => {
  const { repo } = makeDisciplineRepo(t)
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(store, work)

  // 1. MCP claim_task omits worktree/branch -> inferred from session's existing worktree.
  const mcpWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_mcp_auto" })
  const t1 = await work.createTask({ title: "MCP auto worktree", project: "rattorney" })
  assert.ok(t1.ok && t1.value)
  const deps: RattorneyMcpDeps = { engine, store, work, defaultSession: "ses_mcp_auto", repoRoot: repo, warn: () => {} }
  const mcpOut = await callMcp(deps, "claim_task", { id: t1.value.id, session: "ses_mcp_auto" })
  const mcpClaimed = parseMarkedJson(mcpOut) as { claim?: { worktree?: string; branch?: string } }
  assert.equal(mcpClaimed.claim?.worktree, mcpWt.path)
  assert.equal(mcpClaimed.claim?.branch, mcpWt.branch)

  // 2. Explicit worktree/branch overrides inferred values.
  const t2 = await work.createTask({ title: "MCP explicit worktree", project: "rattorney" })
  assert.ok(t2.ok && t2.value)
  const explicitOut = await callMcp(deps, "claim_task", {
    id: t2.value.id,
    session: "ses_mcp_auto",
    worktree: "/custom/wt",
    branch: "feat/custom",
  })
  const explicitClaimed = parseMarkedJson(explicitOut) as { claim?: { worktree?: string; branch?: string } }
  assert.equal(explicitClaimed.claim?.worktree, "/custom/wt")
  assert.equal(explicitClaimed.claim?.branch, "feat/custom")

  // 3. CLI task claim from primary checkout with --session also infers session's worktree/branch.
  const cliWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_cli_auto" })
  const t3 = await work.createTask({ title: "CLI auto worktree", project: "rattorney" })
  assert.ok(t3.ok && t3.value)
  const beforeCwd = process.cwd()
  process.chdir(repo)
  t.after(() => process.chdir(beforeCwd))
  const cliRes = await runCliCapture(["task", "claim", t3.value.id, "--session", "ses_cli_auto"], store)
  assert.equal(cliRes.code, 0, cliRes.err)
  const stored3 = (await store.getTask(t3.value.id))?.value
  assert.equal(stored3?.claim?.worktree, cliWt.path)
  assert.equal(stored3?.claim?.branch, cliWt.branch)
})

test("worktree clean and session.end reclaim protect active claims by claim.sessionId even without claim.worktree", async (t) => {
  const { repo } = makeDisciplineRepo(t)
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(store, work)

  const claimedWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_no_wt_field" })
  const taskRes = await work.createTask({ title: "Claimed without worktree field", project: "rattorney" })
  assert.ok(taskRes.ok && taskRes.value)
  // Claim directly through WorkEngine WITHOUT worktree/branch (simulating legacy/older claims).
  assert.equal((await work.claimTask({ taskId: taskRes.value.id, sessionId: "ses_no_wt_field" })).ok, true)
  assert.equal((await store.getTask(taskRes.value.id))?.value.claim?.worktree, undefined)

  // 1. session.end must keep the worktree because ses_no_wt_field holds an active claim.
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo, findProcessInside: () => undefined })
  await tool.handle({ kind: "session.end", ide: "claude-code", sessionId: "ses_no_wt_field", reason: "stop" })
  assert.equal(existsSync(claimedWt.path), true, "session.end must protect worktree via claim.sessionId")

  // 2. rattorney worktree clean --apply --untouched-age 0 must also keep it.
  const beforeCwd = process.cwd()
  process.chdir(repo)
  t.after(() => process.chdir(beforeCwd))
  const cleaned = await runCliCapture(["worktree", "clean", "--apply", "--untouched-age", "0", "--json"], store)
  assert.equal(cleaned.code, 0, cleaned.err)
  assert.equal(existsSync(claimedWt.path), true, "worktree clean must protect worktree via claim.sessionId")
})

test("createTask and updateTask refuse unleased status 'ongoing' across engine, MCP, and CLI", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(store, work)
  const deps: RattorneyMcpDeps = { engine, store, work, defaultSession: "ses_status_guard", warn: () => {} }

  // 1. Engine createTask with status: ongoing is refused.
  const badCreate = await work.createTask({ title: "Direct ongoing", project: "rattorney", status: "ongoing" })
  assert.equal(badCreate.ok, false)
  assert.equal(badCreate.reason, "invalid-target")
  assert.match(badCreate.detail ?? "", /claim/i)

  // 2. CLI task create --status ongoing is refused.
  const cliCreate = await runCliCapture(["task", "create", "--project", "rattorney", "--title", "CLI ongoing", "--status", "ongoing"], store)
  assert.equal(cliCreate.code, 1)
  assert.match(cliCreate.err, /claim/i)

  // 3. Open task cannot be updated to status: ongoing without an active claim.
  const openRes = await work.createTask({ title: "Open task", project: "rattorney", status: "open" })
  assert.ok(openRes.ok && openRes.value)
  const id = openRes.value.id

  const badUpdate = await work.updateTask(id, { status: "ongoing" }, { sessionId: "ses_status_guard" })
  assert.equal(badUpdate.ok, false)
  assert.equal(badUpdate.reason, "invalid-target")
  assert.match(badUpdate.detail ?? "", /claim/i)
  assert.equal((await work.getTask(id))?.status, "open")

  const mcpUpdate = await callMcp(deps, "update_task", { id, status: "ongoing" })
  assert.match(mcpUpdate, /claim/i)
  assert.equal((await work.getTask(id))?.status, "open")

  const cliUpdate = await runCliCapture(["task", "update", id, "--status", "ongoing", "--session", "ses_status_guard"], store)
  assert.equal(cliUpdate.code, 1)
  assert.match(cliUpdate.err, /claim/i)

  // 4. Once claimed properly, updating with status: ongoing while lease is active still succeeds.
  assert.equal((await work.claimTask({ taskId: id, sessionId: "ses_status_guard" })).ok, true)
  const leasedUpdate = await work.updateTask(id, { status: "ongoing", title: "Open task renamed" }, { sessionId: "ses_status_guard" })
  assert.equal(leasedUpdate.ok, true)
  assert.equal(leasedUpdate.value?.status, "ongoing")
  assert.equal(leasedUpdate.value?.title, "Open task renamed")

  // 5. After release (expired lease), moving back to ongoing without re-claiming is refused again.
  assert.equal((await work.releaseTask({ taskId: id, sessionId: "ses_status_guard" })).ok, true)
  const afterRelease = await work.updateTask(id, { status: "ongoing" }, { sessionId: "ses_status_guard" })
  assert.equal(afterRelease.ok, false)
  assert.equal(afterRelease.reason, "invalid-target")
})
