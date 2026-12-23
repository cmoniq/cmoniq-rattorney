import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { runCli } from "../src/cli/main.js"
import { handleRattorneyMcpRequest } from "../src/adapters/mcp-server.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { gitDir } from "../src/hooks/git-checkout.js"
import { formatPreCommitOutageRefusal } from "../src/hooks/offline-recovery.js"
import { MemoryStore } from "../src/store/memory.js"
import { runRequestTool, sessionWorktreeNoteFor } from "../src/adapters/request-tool-core.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { createSessionWorktree, declaresWorktreeDiscipline, sessionBranch, sessionWorktreePath } from "../src/worktree/create-session-worktree.js"
import { readWorktreeSession } from "../src/worktree/worktree-session.js"
import { captureStreams } from "./cli-capture.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "../src/index.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"

// --- session-worktree-lifecycle.test.ts ---
{
/**
 * The worktree of a session, created by the lifecycle call of rattorney.
 *
 * Every test works in a scratch repository of its own: the hooks of this machine are turned off
 * in it (`core.hooksPath=/dev/null`), so nothing outside the scratch directory is touched.
 */

/** A scratch repository, with or without the marker of the discipline of the worktree. */
function makeRepo(declares: boolean): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-session-worktree-")))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "session@test"])
  git(["config", "user.name", "Session Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "the repository\n")
  if (declares) {
    mkdirSync(join(repo, ".rattorney"), { recursive: true })
    writeFileSync(
      join(repo, ".rattorney", "worktree.json"),
      JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }),
    )
  }
  git(["add", "."])
  git(["commit", "-q", "-m", "init"])
  return repo
}

/** The branch a checkout holds. */
function branchOf(path: string): string {
  return execFileSync("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).trim()
}

test("the worktree of a session is created on a branch of its own, inside .worktrees/", () => {
  const repo = makeRepo(true)
  const expectedPath = join(repo, ".worktrees", "abc123")
  try {
    const worktree = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })

    assert.equal(worktree.created, true, "the worktree is created")
    assert.equal(worktree.declared, true, "the repository declares the discipline")
    assert.equal(worktree.branch, sessionBranch("ses_abc123"), "the branch belongs to the session")
    assert.equal(worktree.branch, "session/abc123")
    assert.equal(
      worktree.path,
      expectedPath,
      "the worktree lives inside .worktrees/ under the checkout",
    )
    assert.ok(existsSync(worktree.path), "the worktree is there")
    assert.equal(branchOf(worktree.path), "session/abc123", "the worktree sits on the branch")
    assert.equal(
      readWorktreeSession(worktree.path),
      "ses_abc123",
      "the worktree carries the session that owns it",
    )
    const status = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }).trim()
    assert.equal(status, "", ".worktrees is excluded via .git/info/exclude so primary status stays clean")
  } finally {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", expectedPath], {
      encoding: "utf8",
    })
  }
})

test("a repository that does not declare the discipline gets no worktree", () => {
  const repo = makeRepo(false)
  try {
    assert.equal(declaresWorktreeDiscipline(repo), false, "the marker is missing")
    const worktree = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })

    assert.equal(worktree.created, false, "no worktree is created")
    assert.equal(worktree.declared, false, "the repository does not declare the discipline")
    assert.equal(existsSync(worktree.path), false, "nothing is written")
  } finally {
    // nothing to clean up: no worktree was created
  }
})

test("the call is idempotent: a worktree that exists already is the worktree of the session", () => {
  const repo = makeRepo(true)
  const path = sessionWorktreePath(repo, "ses_abc123")
  try {
    const first = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })
    const second = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })

    assert.equal(first.created, true, "the first call creates the worktree")
    assert.equal(second.created, false, "the second call creates nothing")
    assert.equal(second.declared, true, "the discipline still holds")
    assert.equal(second.path, first.path, "the same worktree is named")
    assert.equal(second.branch, first.branch, "the same branch is named")
  } finally {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", path], { encoding: "utf8" })
  }
})

test("the lifecycle call of the command line names the worktree of the session", async () => {
  const repo = makeRepo(true)
  const expectedPath = join(repo, ".worktrees", "abc123")
  const before = process.cwd()
  const capture = captureStreams()
  try {
    process.chdir(repo)
    const code = await runCli(["worktree", "session", "ses_abc123", "--json"])
    capture.restore()

    assert.equal(code, 0, `the command succeeds, got: ${capture.stderr.join("")}`)
    const answer = JSON.parse(capture.stdout.join("")) as { path?: string; branch?: string }
    assert.equal(answer.path, expectedPath, "the path is named")
    assert.equal(answer.branch, "session/abc123", "the branch is named")
    assert.ok(existsSync(answer.path ?? ""), "the worktree is there")
  } finally {
    capture.restore()
    process.chdir(before)
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", expectedPath], {
      encoding: "utf8",
    })
  }
})

test("the command line refuses a repository that does not declare the discipline", async () => {
  const repo = makeRepo(false)
  const before = process.cwd()
  const capture = captureStreams()
  try {
    process.chdir(repo)
    const code = await runCli(["worktree", "session", "ses_abc123"])
    capture.restore()

    assert.equal(code, 1, "the command refuses")
    assert.match(
      capture.stderr.join(""),
      /does not declare the discipline of the worktree/,
      "the refusal names the verdict",
    )
  } finally {
    capture.restore()
    process.chdir(before)
  }
})

test("read_request does not create a session worktree unless the host opts in", async () => {
  const repo = makeRepo(true)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_no_opt_in"
  await engine.recordPrompt({ session, prompt: "Add a note." })
  const before = process.cwd()
  try {
    process.chdir(repo)
    const answer = await runRequestTool(
      "read_request",
      {
        facts: "Simon wants a note.",
        requests: [{ title: "Note", "requested-action": "add note", "expected-result": "note exists" }],
      },
      { engine, store, session },
    )
    assert.match(answer, /reading is on record/i)
    assert.doesNotMatch(answer, /The worktree of the session/)
    assert.equal(existsSync(sessionWorktreePath(repo, session)), false, "no worktree is created without opt-in")
  } finally {
    process.chdir(before)
  }
})

test("read_request creates the session worktree and appends its note when the host opts in", async () => {
  const repo = makeRepo(true)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_with_opt_in"
  await engine.recordPrompt({ session, prompt: "Add a note." })
  const worktreePath = sessionWorktreePath(repo, session)
  try {
    const answer = await runRequestTool(
      "read_request",
      {
        facts: "Simon wants a note.",
        requests: [{ title: "Note", "requested-action": "add note", "expected-result": "note exists" }],
      },
      { engine, store, session, ensureSessionWorktree: sessionWorktreeNoteFor(repo) },
    )
    assert.match(answer, /reading is on record/i)
    assert.ok(answer.includes(`The worktree of the session ${session} is ${worktreePath}.`))
    assert.ok(answer.includes(`Its branch is ${sessionBranch(session)}.`))
    assert.equal(existsSync(worktreePath), true, "the opted-in host creates the worktree")
  } finally {
    if (existsSync(worktreePath)) {
      execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], { encoding: "utf8" })
    }
  }
})

test("MCP validate_request binds commit approval to the session's linked worktree", async () => {
  const repo = makeRepo(true)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_mcp_wt_approval"
  const worktree = createSessionWorktree({ repoRoot: repo, sessionId: session })
  try {
    writeFileSync(join(worktree.path, "note.txt"), "edited inside linked worktree\n")
    await engine.recordPrompt({ session, prompt: "Add note.txt.", repo })
    await engine.recordReading({
      session,
      facts: "Add note.txt.",
      requests: [{ title: "Add note", "requested-action": "write note.txt", "expected-result": "note.txt exists" }],
    })
    const rec = await engine.currentRecord(session)
    assert.ok(rec)
    await engine.recordWrittenPaths(session, ["note.txt"])
    const reqId = rec.requests[0]!.id

    const res = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "validate_request",
          arguments: {
            session,
            request: reqId,
            verdict: "completed",
            expected_result: "note.txt exists",
            evidence: "wrote note.txt in linked worktree",
          },
        },
      },
      { engine, store, work: new WorkEngine(store), defaultSession: session, repoRoot: repo },
    )
    const text = (res?.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ?? ""
    assert.match(text, /Validation recorded/i)
    const wtToken = await store.getApprovalToken(gitDir(worktree.path))
    assert.ok(wtToken, "approval token is bound to the linked worktree gitDir")
    assert.equal(wtToken.requestId, reqId)
    const primaryToken = await store.getApprovalToken(gitDir(repo))
    assert.equal(primaryToken, undefined, "primary checkout receives no stray approval token")
  } finally {
    if (existsSync(worktree.path)) {
      execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktree.path], { encoding: "utf8" })
    }
  }
})

test("formatPreCommitOutageRefusal uses offline-mode headline when offline cache holds no approval", async () => {
  const repo = makeRepo(false)
  const store = new MemoryStore()
  const text = await formatPreCommitOutageRefusal(
    store,
    repo,
    new Error("The board http://127.0.0.1:8787 is unreachable and the offline cache holds no approval for /repo."),
    {},
    ["README.md"],
  )
  assert.match(text, /Offline mode: no commit approval is bound for this checkout:/)
})

test("createSessionWorktree reattaches when the session branch exists without its worktree directory", () => {
  const repo = makeRepo(true)
  const session = "ses_reattach"
  const worktreePath = sessionWorktreePath(repo, session)
  try {
    const first = createSessionWorktree({ repoRoot: repo, sessionId: session })
    assert.equal(first.created, true)
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], { encoding: "utf8" })
    assert.equal(existsSync(worktreePath), false)

    const second = createSessionWorktree({ repoRoot: repo, sessionId: session })
    assert.equal(second.created, true)
    assert.equal(second.declared, true)
    assert.equal(second.branch, sessionBranch(session))
    assert.equal(existsSync(worktreePath), true)
    assert.equal(branchOf(worktreePath), sessionBranch(session))
  } finally {
    if (existsSync(worktreePath)) {
      execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], { encoding: "utf8" })
    }
  }
})

test("read_request still returns its recorded reading when ensureSessionWorktree throws", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_wt_throws"
  const logs: string[] = []
  await engine.recordPrompt({ session, prompt: "Add a note." })

  const answer = await runRequestTool(
    "read_request",
    {
      facts: "Simon wants a note.",
      requests: [{ title: "Note", "requested-action": "add note", "expected-result": "note exists" }],
    },
    {
      engine,
      store,
      session,
      log: (line) => logs.push(line),
      ensureSessionWorktree: () => {
        throw new Error("simulated git worktree failure")
      },
    },
  )
  assert.match(answer, /reading is on record/i)
  assert.equal(logs.some((line) => line.includes("simulated git worktree failure")), true)
})
}

// --- session-worktree-mcp-tool.test.ts ---
{
/**
 * The worktree tool of the MCP server.
 *
 * The worktree of a session belongs to rattorney: the tool creates it and names it. The test
 * works in a scratch repository of its own, so nothing outside the scratch directory is touched.
 */

/** A scratch repository, with or without the marker of the discipline of the worktree. */
function makeRepo(declares: boolean): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-mcp-worktree-")))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "session@test"])
  git(["config", "user.name", "Session Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "the repository\n")
  if (declares) {
    mkdirSync(join(repo, ".rattorney"), { recursive: true })
    writeFileSync(
      join(repo, ".rattorney", "worktree.json"),
      JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }),
    )
  }
  git(["add", "."])
  git(["commit", "-q", "-m", "init"])
  return repo
}

function makeMcpDeps(repoRoot: string): RattorneyMcpDeps {
  const store = new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_default",
    repoRoot,
    warn: () => {},
  }
}

async function callTool(
  deps: RattorneyMcpDeps,
  method: string,
  params: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  return (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method, params },
    deps,
  )) as JsonRpcResponse
}

async function toolNames(deps: RattorneyMcpDeps): Promise<string[]> {
  const res = await callTool(deps, "tools/list", {})
  const result = res.result as { tools?: Array<{ name: string }> }
  return (result.tools ?? []).map((tool) => tool.name)
}

async function callCreateSessionWorktree(
  deps: RattorneyMcpDeps,
  session: string,
): Promise<Record<string, unknown>> {
  const res = await callTool(deps, "tools/call", {
    name: "create_session_worktree",
    arguments: { session },
  })
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, unknown>
}

test("the MCP server offers create_session_worktree beside read_request", async () => {
  const repo = makeRepo(true)
  const names = await toolNames(makeMcpDeps(repo))
  assert.ok(names.includes("read_request"), "the server offers read_request")
  assert.ok(names.includes("create_session_worktree"), "the server offers create_session_worktree")
})

test("the tool creates the worktree of the session and names it", async (t) => {
  const repo = makeRepo(true)
  const before = process.cwd()
  process.chdir(repo)
  t.after(() => process.chdir(before))

  const answer = await callCreateSessionWorktree(makeMcpDeps(repo), "ses_abc123")

  assert.equal(answer.session, "ses_abc123")
  assert.equal(answer.branch, "session/abc123")
  assert.equal(answer.created, true)
  assert.equal(answer.declared, true)
  assert.equal(typeof answer.path, "string")
  assert.ok(existsSync(answer.path as string), "the worktree of the session exists")
  const branch = execFileSync("git", ["-C", answer.path as string, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).trim()
  assert.equal(branch, "session/abc123")
})

test("the tool names the worktree that exists already without creating a second one", async (t) => {
  const repo = makeRepo(true)
  const before = process.cwd()
  process.chdir(repo)
  t.after(() => process.chdir(before))

  const deps = makeMcpDeps(repo)
  const first = await callCreateSessionWorktree(deps, "ses_abc123")
  const second = await callCreateSessionWorktree(deps, "ses_abc123")

  assert.equal(first.path, second.path)
  assert.equal(second.created, false)
  assert.equal(second.declared, true)
})

test("the tool names no worktree in a repository without the discipline of the worktree", async (t) => {
  const repo = makeRepo(false)
  const before = process.cwd()
  process.chdir(repo)
  t.after(() => process.chdir(before))

  const answer = await callCreateSessionWorktree(makeMcpDeps(repo), "ses_abc123")

  assert.equal(answer.created, false)
  assert.equal(answer.declared, false)
  assert.match(String(answer.reason), /does not declare the discipline of the worktree/)
})

test("create_session_worktree resolves repo from explicit cwd or deps.repoRoot when process.cwd() is not a repo", async (t) => {
  const repo = makeRepo(true)
  const nonRepo = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-mcp-downloads-")))
  const before = process.cwd()
  process.chdir(nonRepo)
  t.after(() => process.chdir(before))

  const fromRepoRoot = await callCreateSessionWorktree(makeMcpDeps(repo), "ses_from_deps")
  assert.equal(fromRepoRoot.created, true)
  assert.equal(fromRepoRoot.path, join(repo, ".worktrees", "from_deps"))

  const depsWithoutRepo: RattorneyMcpDeps = { ...makeMcpDeps(repo), repoRoot: undefined }
  const res = await callTool(depsWithoutRepo, "tools/call", {
    name: "create_session_worktree",
    arguments: { session: "ses_from_cwd", cwd: repo },
  })
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const fromExplicitCwd = JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, unknown>
  assert.equal(fromExplicitCwd.created, true)
  assert.equal(fromExplicitCwd.path, join(repo, ".worktrees", "from_cwd"))
})
}

// --- session-end-worktree-reclaim.test.ts ---
{
/**
 * Proves t-60ea69 / SRQ-HRN-059: session.end reclaims clean untouched or landed session
 * worktrees for hook-per-process IDEs while preserving eager-on-Turn-1 creation and protecting
 * dirty, unlanded, claimed, and OpenCode-managed worktrees.
 */

function makeDisciplineRepo(t: test.TestContext): { repo: string; git: (args: string[], cwd?: string) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-session-reclaim-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "reclaim@test"])
  git(["config", "user.name", "Reclaim Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(join(repo, ".rattorney", "worktree.json"), JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }))
  writeFileSync(join(repo, "README.md"), "hello\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  return { repo, git }
}

test("session.end reclaims clean untouched worktrees across Antigravity, Claude Code, and Codex and allows fresh eager recreation", async (t) => {
  const { repo, git } = makeDisciplineRepo(t)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo, findProcessInside: () => undefined })

  for (const ide of ["antigravity", "claude-code", "codex"] as const) {
    const sessionId = `ses_reclaim_${ide}`
    const created = createSessionWorktree({ repoRoot: repo, sessionId })
    assert.equal(created.created, true)
    assert.equal(existsSync(created.path), true)

    await tool.handle({ kind: "session.end", ide, sessionId, reason: "stop" })

    assert.equal(existsSync(created.path), false, `${ide}: untouched worktree reclaimed on session.end`)
    assert.equal(git(["branch", "--list", created.branch]).trim(), "", `${ide}: session branch deleted`)

    // Follow-up turn transparently recreates a fresh worktree off main (eager-on-Turn-1 preserved).
    const recreated = createSessionWorktree({ repoRoot: repo, sessionId })
    assert.equal(recreated.created, true)
    assert.equal(existsSync(recreated.path), true)
    await tool.handle({ kind: "session.end", ide, sessionId, reason: "stop" })
    assert.equal(existsSync(recreated.path), false)
  }
})

test("session.end reclaims clean landed worktrees while sparing dirty, unlanded, claimed, and OpenCode worktrees", async (t) => {
  const { repo, git } = makeDisciplineRepo(t)
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(store, work)
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo, findProcessInside: () => undefined })

  // 1. Clean landed worktree -> reclaimed on Antigravity session.end.
  const landedWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_landed" })
  git(["update-ref", `refs/landed/${landedWt.branch}/2026-01-01`, "HEAD"])
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_landed", reason: "NO_TOOL_CALL" })
  assert.equal(existsSync(landedWt.path), false)

  // 2. Dirty worktree -> kept.
  const dirtyWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_dirty" })
  writeFileSync(join(dirtyWt.path, "draft.txt"), "wip\n")
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_dirty", reason: "NO_TOOL_CALL" })
  assert.equal(existsSync(dirtyWt.path), true)

  // 3. Unlanded commit ahead of main -> kept.
  const aheadWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_ahead" })
  writeFileSync(join(aheadWt.path, "feat.txt"), "new\n")
  git(["add", "feat.txt"], aheadWt.path)
  git(["commit", "-q", "-m", "unlanded work"], aheadWt.path)
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_ahead", reason: "NO_TOOL_CALL" })
  assert.equal(existsSync(aheadWt.path), true)

  // 4. Active task claim -> kept.
  const claimedWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_claimed" })
  const taskRes = await work.createTask({ title: "Claimed work", project: "rattorney" })
  assert.equal(taskRes.ok, true)
  await work.claimTask({ taskId: taskRes.value!.id, sessionId: "ses_claimed", worktree: claimedWt.path })
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_claimed", reason: "NO_TOOL_CALL" })
  assert.equal(existsSync(claimedWt.path), true)

  // 5. OpenCode session -> skipped so ide-adapter can move the session out first (SRQ-HRN-059).
  const ocWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_opencode" })
  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_opencode", reason: "idle" })
  assert.equal(existsSync(ocWt.path), true)

  // 6. Antigravity per-turn Stop (NO_TOOL_CALL) on an untouched active-conversation worktree -> kept
  //    (avoids destroying and recreating the worktree between consecutive turns).
  const agyTurnWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_agy_turn" })
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_agy_turn", reason: "NO_TOOL_CALL" })
  assert.equal(existsSync(agyTurnWt.path), true, "antigravity per-turn NO_TOOL_CALL keeps untouched worktree")
})
}
