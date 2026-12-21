/**
 * Tests for SRQ-RAT-075: nested independent git repositories inside a guarded primary checkout.
 *
 * Ensures a nested independent git repo (such as `02_configs/secrets`) is not blocked by its
 * parent repo's primary-checkout guard, while regular parent files and nested repos that declare
 * their own `.rattorney/worktree.json` remain protected.
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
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
