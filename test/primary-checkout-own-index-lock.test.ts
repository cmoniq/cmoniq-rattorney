import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { readWorktreeFacts } from "../src/hooks/git.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { makeRepo } from "./worktree-helpers.js"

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
    prompt: "recover own worktree index.lock",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await engine.recordReading({
    session: sessionId,
    facts: "a zero-byte lock exists",
    requests: [{ "requested-action": "remove stale lock", "expected-result": "lock file gone" }],
  })
  assert.equal(reading.ok, true, `recordReading failed: ${JSON.stringify(reading)}`)
}

function declareWorktreeConfig(repo: string): void {
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: ["06_agents_working_directory"], isolated_branches: [] }, null, 2),
  )
}

test("SRQ-RAT-075: permits own-worktree index.lock recovery while blocking primary, foreign-worktree, non-lock, wildcard, and traversal paths", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-own-index-lock-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const ownWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_own_lock" })
  const otherWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses_other_lock" })
  assert.equal(ownWt.declared, true)
  assert.equal(otherWt.declared, true)

  const ownGitDir = readWorktreeFacts(ownWt.path)!.gitDir
  const otherGitDir = readWorktreeFacts(otherWt.path)!.gitDir
  const ownLock = join(ownGitDir, "index.lock")
  const otherLock = join(otherGitDir, "index.lock")
  const primaryLock = join(repo, ".git", "index.lock")

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const ownTool = createSessionContractTool({ engine, store, defaultCwd: ownWt.path })
  await openWorkingSession(ownTool, engine, "ses_own_lock", ownWt.path, "antigravity")

  // 1. Own session removing its own worktree index.lock is allowed from worktree cwd and from primary cwd.
  for (const [cwd, command] of [
    [ownWt.path, `rm -f ${ownLock}`],
    [ownWt.path, `unlink ${ownLock}`],
    [repo, `rm -f ${ownLock}`],
    [repo, `cd ${ownWt.path} && rm -f ${ownLock}`],
  ] as const) {
    const allowed = await ownTool.handle({
      kind: "tool.before",
      ide: "antigravity",
      sessionId: "ses_own_lock",
      cwd,
      tool: "run_command",
      command,
    })
    assert.deepEqual(allowed, [], `expected own-worktree lock recovery "${command}" from ${cwd} to be allowed`)
  }

  // 2. Primary .git/index.lock, foreign worktree index.lock, non-lock files in own git-dir,
  //    wildcards, traversal tricks, and chained primary writes MUST stay refused.
  for (const [cwd, command] of [
    [ownWt.path, `rm -f ${primaryLock}`],
    [repo, `rm -f ${primaryLock}`],
    [ownWt.path, `rm -f ${otherLock}`],
    [repo, `rm -f ${otherLock}`],
    [ownWt.path, `rm -f ${join(ownGitDir, "HEAD")}`],
    [ownWt.path, `rm -f ${join(ownGitDir, "rattorney-guard-checkout")}`],
    [ownWt.path, `rm -f ${join(ownGitDir, "*")}`],
    [ownWt.path, `rm -f ${ownGitDir}/../ses_other_lock/index.lock`],
    [ownWt.path, `rm -f ${ownGitDir}/../../index.lock`],
    [ownWt.path, `rm -f ${ownLock} && touch ${join(repo, "leak.txt")}`],
  ] as const) {
    const refused = await ownTool.handle({
      kind: "tool.before",
      ide: "antigravity",
      sessionId: "ses_own_lock",
      cwd,
      tool: "run_command",
      command,
    })
    assert.equal(refused[0]?.kind, "refuse", `expected "${command}" from ${cwd} to remain refused`)
  }

  // 3. A session without a linked worktree cannot remove any worktree index.lock.
  const homelessTool = createSessionContractTool({ engine, store, defaultCwd: repo })
  await openWorkingSession(homelessTool, engine, "ses_no_worktree", repo, "antigravity")
  const homelessRefused = await homelessTool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_no_worktree",
    cwd: repo,
    tool: "run_command",
    command: `rm -f ${ownLock}`,
  })
  assert.equal(homelessRefused[0]?.kind, "refuse")
})
