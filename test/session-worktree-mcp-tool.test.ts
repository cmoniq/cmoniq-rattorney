import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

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
