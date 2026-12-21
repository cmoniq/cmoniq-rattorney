/**
 * Regression test for SRQ-RAT-075: non-filesystem mutating MCP and UI tools (such as
 * `update_task`, `create_task`, `close_task`, and `update_steps`) carry no file path and must
 * not be refused by the primary-checkout guard when a session runs in the primary checkout.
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
