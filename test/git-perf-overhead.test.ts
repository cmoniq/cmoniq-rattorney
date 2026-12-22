import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createGitConfigCache, createWorktreeFactsCache } from "../src/hooks/git-facts-cache.js"
import {
  createSessionContractTool,
  gitApprovedPaths,
  gitBuildApprovedTree,
  gitDir,
  handleRattorneyMcpRequest,
  MemoryStore,
  readWorktreeFacts,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function initRepo(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rat-git-perf-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test"])
  git(dir, ["config", "user.email", "test@localhost"])
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# init\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

test("readWorktreeFacts and stat-validated caches work across primary/worktree and invalidate on branch/config edits", (t) => {
  const repo = initRepo(t)
  const wtDir = join(tmpdir(), `rat-wt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
  git(repo, ["worktree", "add", "-b", "feat/cache", wtDir])
  t.after(() => {
    try {
      git(repo, ["worktree", "remove", "--force", wtDir])
    } catch {
      rmSync(wtDir, { recursive: true, force: true })
    }
  })

  let factCalls = 0
  const cachedFacts = createWorktreeFactsCache((dir) => {
    factCalls += 1
    return readWorktreeFacts(dir)
  })

  const p1 = cachedFacts(repo)
  const p2 = cachedFacts(repo)
  assert.ok(p1 && p2)
  assert.equal(factCalls, 1, "second call hits cache")
  assert.equal(p1.branch, "main")
  assert.equal(p1.isPrimaryCheckout, true)
  assert.equal(p1.repoRoot, repo)

  const w1 = cachedFacts(wtDir)
  assert.ok(w1)
  assert.equal(w1.branch, "feat/cache")
  assert.equal(w1.isPrimaryCheckout, false)
  assert.equal(w1.repoCommon, p1.repoCommon)
  assert.equal(factCalls, 2)

  // Branch switch mutates HEAD and immediately invalidates the cache.
  git(repo, ["checkout", "-b", "topic/switched"])
  const p3 = cachedFacts(repo)
  assert.equal(p3?.branch, "topic/switched")
  assert.equal(factCalls, 3)

  // git config cache hits on repeat and immediately invalidates when local config changes.
  let cfgCalls = 0
  const cfgCache = createGitConfigCache(
    (cwd, key) => {
      cfgCalls += 1
      try {
        return git(cwd, ["config", "--get", key]).trim()
      } catch {
        return ""
      }
    },
    () => "",
  )
  assert.equal(cfgCache.getLocal(repo, p1.repoCommon, "rattorney.guardMainBranch"), "")
  assert.equal(cfgCache.getLocal(repo, p1.repoCommon, "rattorney.guardMainBranch"), "")
  assert.equal(cfgCalls, 1)

  git(repo, ["config", "rattorney.guardMainBranch", "block"])
  assert.equal(cfgCache.getLocal(repo, p1.repoCommon, "rattorney.guardMainBranch"), "block")
  assert.equal(cfgCalls, 2)
})

test("session-contract-tool skips checkout lookup on read-only PostToolUse and avoids duplicate PreToolUse resolveFacts", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  let resolveCount = 0
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/repo/.worktrees/feat",
    resolveFacts: () => {
      resolveCount += 1
      return {
        repoRoot: "/repo/.worktrees/feat",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git/worktrees/feat",
        branch: "feat/x",
        isPrimaryCheckout: false,
      }
    },
    guardMode: () => "warn",
    checkoutGuardMode: () => "off",
  })

  await engine.recordPrompt({ session: "s_perf", prompt: "edit file", repo: "/repo/.worktrees/feat" })
  await engine.recordReading({
    session: "s_perf",
    requests: [{ "requested-action": "edit a.ts", "expected-result": "a.ts updated" }],
  })
  resolveCount = 0

  // Read-only PostToolUse hooks must not resolve git worktree facts at all.
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Read", path: "/repo/.worktrees/feat/a.ts", result: "ok", cwd: "/repo/.worktrees/feat" })
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Grep", result: "ok", cwd: "/repo/.worktrees/feat" })
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Bash", command: "git status", result: "ok", cwd: "/repo/.worktrees/feat" })
  assert.equal(resolveCount, 0, "read-only PostToolUse should not invoke resolveFacts")

  // Mutating PreToolUse reuses checkout facts instead of calling resolveFacts twice.
  await tool.handle({ kind: "tool.before", ide: "claude-code", sessionId: "s_perf", tool: "Edit", path: "/repo/.worktrees/feat/a.ts", cwd: "/repo/.worktrees/feat" })
  assert.equal(resolveCount, 1, "PreToolUse Edit should resolve facts only once")

  // Mutating PostToolUse still records written path.
  await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s_perf", tool: "Edit", path: "/repo/.worktrees/feat/a.ts", result: "ok", cwd: "/repo/.worktrees/feat" })
  assert.deepEqual((await engine.governingRecord("s_perf"))?.paths, ["a.ts"])
})

test("batched gitApprovedPaths, gitBuildApprovedTree, and batch validate_request bind identical approval trees", async (t) => {
  const repo = initRepo(t)
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n", "utf8")
  writeFileSync(join(repo, "ignored.log"), "skip\n", "utf8")
  const files: string[] = []
  for (let i = 0; i < 8; i += 1) {
    const name = `mod_${i}.ts`
    writeFileSync(join(repo, name), `export const v${i} = ${i}\n`, "utf8")
    files.push(name)
  }
  unlinkSync(join(repo, "README.md"))

  const approved = gitApprovedPaths(repo, [...files, "README.md", "ignored.log", "nonexistent.ts", "../outside.ts"])
  assert.deepEqual(approved, [...files, "README.md"])

  const batchedTree = gitBuildApprovedTree(repo, approved)
  git(repo, ["add", "-A", "--", ...approved])
  assert.equal(batchedTree, git(repo, ["write-tree"]).trim())

  // Error fallback still names the exact failing path.
  assert.throws(() => gitBuildApprovedTree(repo, ["mod_0.ts", "ignored.log"]), /the path cannot be approved: ignored\.log/)

  // Batch validate_request omitting expected-result binds commit approval cleanly across all items.
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps = { engine, store, work: new WorkEngine(store), defaultSession: "s_batch", repoRoot: repo, warn: () => {} }
  await engine.recordPrompt({ session: "s_batch", prompt: "do 3 tasks", repo })
  const reading = await engine.recordReading({
    session: "s_batch",
    requests: [
      { "requested-action": "task 1", "expected-result": "r1 done" },
      { "requested-action": "task 2", "expected-result": "r2 done" },
      { "requested-action": "task 3", "expected-result": "r3 done" },
    ],
  })
  await engine.recordWrittenPaths("s_batch", files)
  const [r1, r2, r3] = reading.raisedIds!

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "s_batch",
          validations: [
            { request: r1, verdict: "completed", evidence: "ok 1" },
            { request: r2, verdict: "completed", evidence: "ok 2" },
            { request: r3, verdict: "completed", evidence: "ok 3" },
          ],
        },
      },
    },
    deps,
  )
  const text = (res?.result as { content: Array<{ text: string }> }).content[0].text
  assert.match(text, /Commit approval bound/)
  const approval = await store.getApprovalToken(gitDir(repo))
  assert.ok(approval)
  assert.equal(approval.tree, gitBuildApprovedTree(repo, files))
  assert.equal((await engine.governingRecord("s_batch"))?.state, "validated")
})
