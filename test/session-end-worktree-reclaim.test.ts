import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"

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
