/**
 * Tests for SRQ-RAT-075: strict primary-checkout write guard through ide-adapter.
 *
 * Covers default `block` when `.rattorney/worktree.json` is declared, explicit overrides,
 * cross-checkout absolute paths targeting the primary checkout, mutating shell commands
 * running inside the primary checkout, `cd`/`git -C` worktree commands, `link_dirs`
 * exemptions, and refusal messages naming the session worktree or `create_session_worktree`.
 */

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { resolveCheckoutGuardMode } from "../src/core/checkout-guard.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { readWorktreeFacts } from "../src/hooks/git.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { makeRepo, makeWorktree } from "./worktree-helpers.js"

function withCleanGuardEnv(t: test.TestContext): void {
  const prevMain = process.env.RATTORNEY_GUARD_MAIN
  const prevCheckout = process.env.RATTORNEY_GUARD_CHECKOUT
  process.env.RATTORNEY_GUARD_MAIN = "off"
  delete process.env.RATTORNEY_GUARD_CHECKOUT
  t.after(() => {
    if (prevMain === undefined) delete process.env.RATTORNEY_GUARD_MAIN
    else process.env.RATTORNEY_GUARD_MAIN = prevMain
    if (prevCheckout === undefined) delete process.env.RATTORNEY_GUARD_CHECKOUT
    else process.env.RATTORNEY_GUARD_CHECKOUT = prevCheckout
  })
}

async function openWorkingSession(
  tool: ReturnType<typeof createSessionContractTool>,
  engine: RequestContractEngine,
  sessionId: string,
  cwd: string,
  ide: AgenticIde = "antigravity",
): Promise<void> {
  await tool.handle({ kind: "session.start", ide, sessionId, cwd })
  await tool.handle({
    kind: "prompt",
    ide,
    sessionId,
    cwd,
    prompt: "edit a file",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await engine.recordReading({
    session: sessionId,
    facts: "edit",
    requests: [{ "requested-action": "edit a file", "expected-result": "file edited" }],
  })
}

function declareWorktreeConfig(repo: string, linkDirs: string[] = ["06_agents_working_directory"]): void {
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: linkDirs, isolated_branches: [] }, null, 2),
  )
}

test("resolveCheckoutGuardMode defaults to block when worktree discipline is declared and honors explicit overrides", () => {
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: false }), "warn")
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: true }), "block")
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: true, config: "warn" }), "warn")
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: true, config: "off" }), "off")
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: true, perCheckout: "off" }), "off")
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: true, env: "off" }), "off")
  assert.equal(resolveCheckoutGuardMode({ worktreeDeclared: true, config: "invalid" }), "block")
})

test("blocks writes in primary checkout by default when .rattorney/worktree.json is declared, across all IDEs", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-primary-block-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)

  for (const ide of ["opencode", "claude-code", "antigravity"] as const) {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
    await openWorkingSession(tool, engine, `ses_${ide}`, repo, ide)

    const actions = await tool.handle({
      kind: "tool.before",
      ide,
      sessionId: `ses_${ide}`,
      cwd: repo,
      tool: "edit_file",
      path: join(repo, "src", "app.ts"),
    })
    assert.equal(actions.length, 1, `${ide} should refuse primary-checkout write`)
    assert.equal(actions[0]?.kind, "refuse")
    if (actions[0]?.kind === "refuse") {
      assert.match(actions[0].reason, /create_session_worktree/)
      assert.match(actions[0].reason, /RATTORNEY_GUARD_CHECKOUT=off/)
    }
  }
})

test("refuses cross-checkout absolute path writes from a linked worktree into the primary checkout and names the session worktree", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-cross-checkout-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const wt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })
  assert.equal(wt.declared, true)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: wt.path })
  await openWorkingSession(tool, engine, "ses_abc123", wt.path)

  // Absolute path targeting the primary checkout from a worktree session -> refused, naming wt.path.
  const refused = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_abc123",
    cwd: wt.path,
    tool: "write_file",
    path: join(repo, "src", "leak.ts"),
  })
  assert.equal(refused.length, 1)
  assert.equal(refused[0]?.kind, "refuse")
  if (refused[0]?.kind === "refuse") {
    assert.ok(refused[0].reason.includes(wt.path), `expected refusal to name ${wt.path}, got: ${refused[0].reason}`)
    assert.match(refused[0].reason, /RATTORNEY_GUARD_CHECKOUT=off/)
  }

  // Same session writing inside its own linked worktree -> allowed.
  const allowed = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_abc123",
    cwd: wt.path,
    tool: "write_file",
    path: join(wt.path, "src", "ok.ts"),
  })
  assert.deepEqual(allowed, [])

  // Session whose cwd is still the primary checkout also gets its existing session worktree path named.
  const primaryTool = createSessionContractTool({ engine, store, defaultCwd: repo })
  const fromPrimary = await primaryTool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_abc123",
    cwd: repo,
    tool: "edit_file",
    path: join(repo, "src", "other.ts"),
  })
  assert.equal(fromPrimary[0]?.kind, "refuse")
  if (fromPrimary[0]?.kind === "refuse") {
    assert.ok(fromPrimary[0].reason.includes(wt.path))
  }
})

test("blocks mutating shell commands running inside the primary checkout while allowing worktree-scoped and external commands", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-primary-shell-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const linked = makeWorktree(repo, tmp, "linked", "session/s1")

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
  await openWorkingSession(tool, engine, "s1", repo)

  // Mutating shell commands with unextracted target paths running in primary checkout -> refused.
  for (const command of ["node script.mjs", "npm run build", 'git commit -m "direct"']) {
    const res = await tool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "s1",
      cwd: repo,
      tool: "bash",
      command,
    })
    assert.equal(res[0]?.kind, "refuse", `expected "${command}" in primary checkout to be refused`)
  }

  // Commands scoped to the linked worktree or writing outside the primary checkout -> allowed.
  for (const command of [
    `cd ${linked} && npm run build`,
    `git -C ${linked} commit -m "in worktree"`,
    `echo ok > ${join(tmp, "outside.txt")}`,
    "rattorney land --request req-1",
  ]) {
    const res = await tool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "s1",
      cwd: repo,
      tool: "bash",
      command,
    })
    assert.deepEqual(res, [], `expected "${command}" to be allowed`)
  }
})

test("exempts link_dirs from .rattorney/worktree.json without exempting sibling prefix paths", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-link-dirs-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo, ["06_agents_working_directory"])
  mkdirSync(join(repo, "06_agents_working_directory", "drafts"), { recursive: true })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
  await openWorkingSession(tool, engine, "s1", repo)

  const inLinkDir = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s1",
    cwd: repo,
    tool: "write_file",
    path: join(repo, "06_agents_working_directory", "drafts", "v1.md"),
  })
  assert.deepEqual(inLinkDir, [])

  const shellInLinkDir = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s1",
    cwd: repo,
    tool: "run_command",
    command: `touch ${join(repo, "06_agents_working_directory", "drafts", "v2.md")}`,
  })
  assert.deepEqual(shellInLinkDir, [])

  // Sibling prefix directory is NOT in link_dirs -> refused.
  const prefixTrap = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s1",
    cwd: repo,
    tool: "write_file",
    path: join(repo, "06_agents_working_directory_extra", "leak.md"),
  })
  assert.equal(prefixTrap[0]?.kind, "refuse")
})

test("keeps warn default without .rattorney/worktree.json and honors env, per-checkout file, and git config overrides", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-guard-overrides-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Without .rattorney/worktree.json -> warns, does not refuse.
  const plain = makeRepo(tmp, "plain")
  const storeA = new MemoryStore()
  const engineA = new RequestContractEngine(storeA, new WorkEngine(storeA))
  const toolA = createSessionContractTool({ engine: engineA, store: storeA, defaultCwd: plain })
  await openWorkingSession(toolA, engineA, "s_plain", plain)
  const warned = await toolA.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s_plain",
    cwd: plain,
    tool: "write",
    path: join(plain, "a.ts"),
  })
  assert.equal(warned[0]?.kind, "say")

  // With .rattorney/worktree.json -> explicit overrides lift block.
  const guarded = makeRepo(tmp, "guarded")
  declareWorktreeConfig(guarded)
  const storeB = new MemoryStore()
  const engineB = new RequestContractEngine(storeB, new WorkEngine(storeB))
  const toolB = createSessionContractTool({ engine: engineB, store: storeB, defaultCwd: guarded })
  await openWorkingSession(toolB, engineB, "s_guarded", guarded)

  // git config rattorney.guardCheckout = off
  execFileSync("git", ["-C", guarded, "config", "rattorney.guardCheckout", "off"])
  assert.deepEqual(
    await toolB.handle({ kind: "tool.before", ide: "opencode", sessionId: "s_guarded", cwd: guarded, tool: "write", path: join(guarded, "a.ts") }),
    [],
  )

  // per-checkout file overrides git config
  writeFileSync(join(readWorktreeFacts(guarded)!.gitDir, "rattorney-guard-checkout"), "block\n")
  const blockedByFile = await toolB.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s_guarded",
    cwd: guarded,
    tool: "write",
    path: join(guarded, "a.ts"),
  })
  assert.equal(blockedByFile[0]?.kind, "refuse")

  // env override wins over per-checkout file
  process.env.RATTORNEY_GUARD_CHECKOUT = "off"
  assert.deepEqual(
    await toolB.handle({ kind: "tool.before", ide: "opencode", sessionId: "s_guarded", cwd: guarded, tool: "write", path: join(guarded, "a.ts") }),
    [],
  )
})

test("blocks adversarial edge cases: redirected rattorney command, subdirectory relative write, and cross-repo nonexistent parent", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-guard-adversarial-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const subDir = join(repo, "packages", "app")
  mkdirSync(subDir, { recursive: true })
  const outsideDir = join(tmp, "outside")
  mkdirSync(outsideDir, { recursive: true })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))

  // 1. rattorney command redirecting into primary checkout -> refused.
  const toolInRepo = createSessionContractTool({ engine, store, defaultCwd: repo })
  await openWorkingSession(toolInRepo, engine, "s_adv1", repo)
  const redir = await toolInRepo.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s_adv1",
    cwd: repo,
    tool: "bash",
    command: `rattorney land > ${join(repo, "leak.log")}`,
  })
  assert.equal(redir[0]?.kind, "refuse")

  // 2. Relative write from a subdirectory of primary checkout -> refused.
  const toolInSub = createSessionContractTool({ engine, store, defaultCwd: subDir })
  await openWorkingSession(toolInSub, engine, "s_adv2", subDir)
  const relSub = await toolInSub.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "s_adv2",
    cwd: subDir,
    tool: "edit_file",
    path: "index.ts",
  })
  assert.equal(relSub[0]?.kind, "refuse")

  // 3. Session outside any git repo writing an absolute path under a nonexistent dir inside primary checkout -> refused.
  const toolOutside = createSessionContractTool({ engine, store, defaultCwd: outsideDir })
  await openWorkingSession(toolOutside, engine, "s_adv3", outsideDir)
  const crossRepo = await toolOutside.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s_adv3",
    cwd: outsideDir,
    tool: "write_file",
    path: join(repo, "brand-new-dir", "nested", "file.ts"),
  })
  assert.equal(crossRepo[0]?.kind, "refuse")
})
