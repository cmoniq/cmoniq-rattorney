import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import test, { afterEach, describe, it } from "node:test"
import { commandWrites, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { resolveCheckoutGuardMode, targetsPrimaryCheckout } from "../src/core/checkout-guard.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { readWorktreeFacts } from "../src/hooks/git.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { makeRepo, makeWorktree } from "./worktree-helpers.js"
import { extractWrittenPaths } from "../src/core/write-detect.js"
import { readWorktreeConfig } from "../src/worktree/worktree-config.js"

// --- primary-checkout-write-guard.test.ts ---
{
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

test("SRQ-RAT-075: primary-checkout guard names rattorney primary realign when refusing primary-checkout git reset, and stays silent on linked worktrees or other writes", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-primary-reset-hint-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const wt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_reset_hint" })
  assert.equal(wt.declared, true)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
  await openWorkingSession(tool, engine, "ses_reset_hint", repo, "claude-code")

  // 1. Primary-checkout git reset forms are refused with the rattorney primary realign hint.
  for (const command of [
    "git reset --hard origin/main",
    `cd ${repo} && git reset -q --hard main`,
    `git -C ${repo} reset --keep origin/main`,
  ]) {
    const actions = await tool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "ses_reset_hint",
      cwd: command.startsWith("git -C") ? wt.path : repo,
      tool: "Bash",
      command,
    })
    assert.equal(actions.length, 1, `expected refusal for "${command}"`)
    assert.equal(actions[0]?.kind, "refuse")
    if (actions[0]?.kind === "refuse") {
      assert.match(actions[0].reason, /rattorney primary realign/)
      assert.match(actions[0].reason, /RATTORNEY_GUARD_CHECKOUT=off/)
      assert.ok(actions[0].reason.includes(wt.path))
    }
  }

  // 2. Non-reset primary-checkout writes are still refused without mentioning rattorney primary realign.
  const editActions = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses_reset_hint",
    cwd: repo,
    tool: "Bash",
    command: "git checkout -b other",
  })
  assert.equal(editActions.length, 1)
  assert.equal(editActions[0]?.kind, "refuse")
  if (editActions[0]?.kind === "refuse") {
    assert.doesNotMatch(editActions[0].reason, /rattorney primary realign/)
  }

  // 3. git reset inside a linked worktree is allowed with zero false positives.
  const wtReset = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses_reset_hint",
    cwd: wt.path,
    tool: "Bash",
    command: `cd ${wt.path} && git reset --hard origin/main`,
  })
  assert.deepEqual(wtReset, [])
})
}

// --- primary-checkout-nested-repo.test.ts ---
{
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

function declareWorktreeConfig(repo: string): void {
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: ["06_agents_working_directory"], isolated_branches: [] }),
  )
}

test("does not treat nested independent git repositories as the parent repo's primary checkout", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-guard-nested-repo-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const parent = makeRepo(tmp, "parent")
  declareWorktreeConfig(parent)
  const nestedParentDir = join(parent, "02_configs")
  mkdirSync(nestedParentDir, { recursive: true })
  const nestedPlain = makeRepo(nestedParentDir, "secrets")
  const nestedGuarded = makeRepo(nestedParentDir, "guarded-nested")
  declareWorktreeConfig(nestedGuarded)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: parent })
  await tool.handle({ kind: "session.start", ide: "antigravity", sessionId: "s_nested", cwd: parent })
  await tool.handle({
    kind: "prompt",
    ide: "antigravity",
    sessionId: "s_nested",
    cwd: parent,
    prompt: "edit nested repo file",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await engine.recordReading({
    session: "s_nested",
    facts: "edit",
    requests: [{ "requested-action": "edit nested repo file", "expected-result": "file edited" }],
  })

  // 1. Write inside a nested independent git repo without worktree discipline -> NOT refused by parent.
  const nestedWrite = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s_nested",
    cwd: parent,
    tool: "edit_file",
    path: join(nestedPlain, "README.md"),
  })
  assert.notEqual(nestedWrite[0]?.kind, "refuse")

  // 2. Shell command targeting the nested repo -> NOT refused by parent.
  const nestedShell = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s_nested",
    cwd: parent,
    tool: "run_command",
    command: `cd ${nestedPlain} && git commit -m "update"`,
  })
  assert.notEqual(nestedShell[0]?.kind, "refuse")

  // 3. Regular file in parent primary checkout -> still refused.
  const parentWrite = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s_nested",
    cwd: parent,
    tool: "edit_file",
    path: join(nestedParentDir, "regular.md"),
  })
  assert.equal(parentWrite[0]?.kind, "refuse")

  // 4. Nested independent git repo that declares its own .rattorney/worktree.json -> still refused by its own guard.
  const guardedNestedWrite = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s_nested",
    cwd: parent,
    tool: "edit_file",
    path: join(nestedGuarded, "a.ts"),
  })
  assert.equal(guardedNestedWrite[0]?.kind, "refuse")
})
}

// --- primary-checkout-non-fs-tools.test.ts ---
{
test("allows non-filesystem mutating MCP and UI tools in the primary checkout while blocking pathless file-write tools", async (t) => {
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

  const tmp = mkdtempSync(join(tmpdir(), "rattorney-guard-nonfs-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }, null, 2),
  )

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
  await tool.handle({ kind: "session.start", ide: "opencode", sessionId: "s_nonfs", cwd: repo })
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "s_nonfs",
    cwd: repo,
    prompt: "update task after landing",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await engine.recordReading({
    session: "s_nonfs",
    facts: "Landing finished and task metadata is still open.",
    requests: [{ "requested-action": "update task", "expected-result": "task updated" }],
  })

  for (const toolName of [
    "update_task",
    "create_task",
    "rattorney_update_task",
    "rattorney_create_task",
    "close_task",
    "update_steps",
  ]) {
    const actions = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s_nonfs",
      cwd: repo,
      tool: toolName,
      input: { id: "t-123", title: "follow-up" },
    })
    assert.deepEqual(actions, [], `${toolName} without a file path must not be blocked on primary checkout`)
  }

  // Known file-write tools without an extractable path still block on primary checkout.
  const pathlessFileWrite = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s_nonfs",
    cwd: repo,
    tool: "apply_patch",
    input: { patch: "*** Begin Patch\n*** End Patch" },
  })
  assert.equal(pathlessFileWrite[0]?.kind, "refuse")

  // A mutating MCP tool that explicitly passes a path inside the primary checkout still blocks.
  const explicitPathWrite = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s_nonfs",
    cwd: repo,
    tool: "custom_update_file",
    path: join(repo, "src", "file.ts"),
  })
  assert.equal(explicitPathWrite[0]?.kind, "refuse")
})
}

describe("primary-checkout-safe-commands", () => {
const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("SRQ-RAT-075: destination path resolution and safe_commands exemptions", () => {
  const primaryRoot = "/tmp/fake-primary-repo"
  const worktreeDir = "/tmp/fake-worktree-repo"

  it("resolves $HOME and ~ on destination paths without misclassifying ln/cp sources as writes", () => {
    const home = process.env["HOME"] ?? homedir()
    const lnCmd = `ln -sf ${primaryRoot}/08_devOps_projects/wotter/config/workstation.json "$HOME/.config/wotter/config.json"`
    assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: lnCmd }, worktreeDir), [
      `${home}/.config/wotter/config.json`,
    ])
    assert.equal(
      targetsPrimaryCheckout({
        tool: "run_command",
        input: { CommandLine: lnCmd },
        cwd: worktreeDir,
        primaryRoot,
        linkDirs: [],
        rawWrittenPaths: extractWrittenPaths("run_command", { CommandLine: lnCmd }, worktreeDir),
      }),
      false,
    )

    const cpTilde = `cp ${primaryRoot}/README.md ~/.local/share/readme-copy.md`
    assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: cpTilde }, worktreeDir), [
      `${home}/.local/share/readme-copy.md`,
    ])

    // Unresolved destination variable must NOT fall back to the read-only source path!
    const unknownDest = `ln -sf ${primaryRoot}/foo "$UNSET_TARGET_DIR/bar"`
    assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: unknownDest }, worktreeDir), [])
  })

  it("exempts configured safe_commands in the primary checkout while blocking redirects, substitutions, and chained writes", () => {
    const check = (command: string, safeCommands: readonly string[] = ["wotter"]) =>
      targetsPrimaryCheckout({
        tool: "run_command",
        input: { CommandLine: command },
        cwd: primaryRoot,
        primaryRoot,
        linkDirs: [],
        safeCommands,
        rawWrittenPaths: extractWrittenPaths("run_command", { CommandLine: command }, primaryRoot),
      })

    assert.equal(check("wotter status"), false)
    assert.equal(check("wotter update pkg-wotter"), false)
    assert.equal(check("/home/dev/.local/bin/wotter update"), false)
    assert.equal(check("wotter update", []), true)
    assert.equal(check("npm run build"), true)
    assert.equal(check(`wotter update > ${primaryRoot}/out.txt`), true)
    assert.equal(check(`wotter update $(touch ${primaryRoot}/x)`), true)
    assert.equal(check(`wotter update && rm -f ${primaryRoot}/README.md`), true)
  })

  it("parses safe_commands from .rattorney/worktree.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-wt-cfg-"))
    tempDirs.push(dir)
    mkdirSync(join(dir, ".rattorney"), { recursive: true })
    writeFileSync(
      join(dir, ".rattorney", "worktree.json"),
      JSON.stringify({ link_dirs: ["shared"], safe_commands: ["wotter"] }),
    )
    const cfg = readWorktreeConfig(dir)
    assert.deepEqual(cfg.linkDirs, ["shared"])
    assert.deepEqual(cfg.safeCommands, ["wotter"])
  })

  it("classifies wotter status, check, and help as read-only while treating update, serve, and unknown forms as writes", () => {
    assert.equal(commandWrites("wotter status"), false)
    assert.equal(commandWrites("wotter status --versions --json"), false)
    assert.equal(commandWrites("wotter --config /tmp/wotter.json status"), false)
    assert.equal(commandWrites("wotter check --config config/workstation.json"), false)
    assert.equal(commandWrites("wotter help"), false)
    assert.equal(commandWrites("wotter --help"), false)
    assert.equal(commandWrites("wotter update"), true)
    assert.equal(commandWrites("wotter update pkg-wotter"), true)
    assert.equal(commandWrites("wotter serve"), true)
    assert.equal(commandWrites("wotter"), true)
    assert.equal(commandWrites("wotter bogus"), true)
  })

  it("places redirections in the shell working directory for git -C, env -C, make -C, and (cd ...) > file", () => {
    const check = (command: string, cwd: string, safeCommands: readonly string[] = []) =>
      targetsPrimaryCheckout({
        tool: "run_command",
        input: { CommandLine: command },
        cwd,
        primaryRoot,
        linkDirs: [],
        safeCommands,
        rawWrittenPaths: extractWrittenPaths("run_command", { CommandLine: command }, cwd),
      })

    // 1. git -C: redirection into primary from primary is refused; redirection in worktree while reading primary passes.
    assert.equal(check("git -C /tmp/other log > README.md", primaryRoot), true)
    assert.equal(check(`git -C ${primaryRoot} show HEAD:README.md > copy.txt`, worktreeDir), false)

    // 2. env -C: redirection into primary from primary is refused; redirection in worktree while reading primary passes.
    assert.equal(check("env -C /tmp/other ls > README.md", primaryRoot), true)
    assert.equal(check(`env -C ${primaryRoot} ls > copy.txt`, worktreeDir), false)

    // 3. make -C: redirection into primary from primary is refused; redirection in worktree with safe make passes (and opaque make -C primary stays refused).
    assert.equal(check("make -C /tmp/other > README.md", primaryRoot), true)
    assert.equal(check(`make -C ${primaryRoot} > copy.txt`, worktreeDir, ["make"]), false)
    assert.equal(check("make -C /tmp/other > copy.txt", worktreeDir), false)
    assert.equal(check(`make -C ${primaryRoot} > copy.txt`, worktreeDir), true)

    // 4. (cd ...) > file: group redirection opens in the outer shell directory, not the subshell's cd target.
    assert.equal(check("(cd /tmp/other && ls) > README.md", primaryRoot), true)
    assert.equal(check(`(cd ${primaryRoot} && ls) > copy.txt`, worktreeDir), false)
    assert.equal(check("(cd /tmp/other) > README.md", primaryRoot), true)
    assert.equal(check(`(cd ${primaryRoot}) > copy.txt`, worktreeDir), false)
  })
})
})
