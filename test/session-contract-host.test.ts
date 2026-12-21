/**
 * Tests for the checkout of a session that the host of the agentic IDE names.
 *
 * The harness moves a session into a worktree after the first prompt: the records of the
 * session and the gate of the session have to follow it, or the session works in one locker
 * and is judged in another.
 */

import assert from "node:assert/strict"
import test from "node:test"
import type { ToolHost } from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { activeCheckoutDir } from "../src/store/offline/checkout-context.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"

function setup(overrides?: Partial<Parameters<typeof createSessionContractTool>[0]>) {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const migrations: Array<{ from: string; to: string; sessionId: string }> = []
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/primary",
    resolveFacts: (dir) => ({
      repoRoot: dir,
      repoCommon: `${dir}/.git`,
      gitDir: `${dir}/.git/worktrees/session`,
      branch: "session/test",
      isPrimaryCheckout: false,
    }),
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    migrateSessionRecords: (from, to, sessionId) => {
      migrations.push({ from, to, sessionId })
    },
    publishContract: async () => {},
    ...overrides,
  })
  return { store, engine, tool, migrations }
}

function hostOf(directory: () => string): ToolHost {
  return {
    ide: "opencode",
    resolveSessionDirectory: async () => directory(),
  }
}

test("the contract tool records the prompt in the checkout the host names", async () => {
  const { engine, tool } = setup()

  tool.attach?.(hostOf(() => "/worktrees/session-1"))
  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })

  const record = await engine.governingRecord("s1")
  assert.ok(record, "the prompt is on record")
  assert.equal(record.repo, "/worktrees/session-1")
})

test("the contract tool judges a write in the checkout the host names", async () => {
  const { engine, tool } = setup()

  tool.attach?.(hostOf(() => "/worktrees/session-1"))
  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })
  await engine.recordReading({
    session: "s1",
    facts: "bug",
    requests: [{ "requested-action": "fix", "expected-result": "fixed" }],
  })

  const checkout = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s1",
    tool: "edit",
    path: "/worktrees/session-1/src/app.ts",
  })
  assert.deepEqual(checkout, [], "the write in the worktree of the session is allowed")
})

test("the records of a session follow it into the checkout it moves to", async () => {
  const { tool, migrations } = setup()
  let directory = "/primary"

  tool.attach?.(hostOf(() => directory))
  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })
  assert.deepEqual(migrations, [], "the session did not move yet")

  directory = "/worktrees/session-1"
  await tool.handle({ kind: "tool.before", ide: "opencode", sessionId: "s1", tool: "edit", path: "/worktrees/session-1/src/app.ts" })

  assert.deepEqual(migrations, [{ from: "/primary", to: "/worktrees/session-1", sessionId: "s1" }])
})

test("the contract tool asks the host for the checkout of the session", async () => {
  const { tool } = setup()
  const asked: string[] = []
  tool.attach?.({
    ide: "opencode",
    resolveSessionDirectory: async (sessionId) => {
      asked.push(sessionId)
      return "/worktrees/session-1"
    },
  })

  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })

  assert.deepEqual(asked, ["s1"], "the tool asks the IDE where the session works")
})
