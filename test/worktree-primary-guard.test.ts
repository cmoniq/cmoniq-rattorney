import { makeRepo, makeWorktree } from "./worktree-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOpenCodeToolHost } from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  MemoryStore,
  readWorktreeFacts,
  RequestContractEngine,
} from "../src/index.js"

test("the session contract tool holds back a writing session in the primary checkout and lets the landing pass", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-checkout-guard-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  const linked = makeWorktree(repo, tmp, "linked", "feature")
  const dirs: Record<string, string> = { ses_primary: repo, ses_worktree: linked }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
  tool.attach?.(
    createOpenCodeToolHost(
      { session: { get: async ({ sessionID }) => ({ location: { directory: dirs[sessionID] } }) } },
      repo,
    ),
  )

  for (const sessionId of ["ses_primary", "ses_worktree"]) {
    await tool.handle({
      kind: "prompt",
      ide: "opencode",
      sessionId,
      prompt: "Write a file.",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    const reading = await engine.recordReading({
      session: sessionId,
      requests: [{ "requested-action": "write a file", "expected-result": "file written" }],
    })
    assert.equal(reading.ok, true)
  }

  // The main guard stays out of the way - the checkout guard is the instrument here.
  const previousMain = process.env.RATTORNEY_GUARD_MAIN
  const previousCheckout = process.env.RATTORNEY_GUARD_CHECKOUT
  process.env.RATTORNEY_GUARD_MAIN = "off"
  process.env.RATTORNEY_GUARD_CHECKOUT = "block"
  t.after(() => {
    if (previousMain === undefined) delete process.env.RATTORNEY_GUARD_MAIN
    else process.env.RATTORNEY_GUARD_MAIN = previousMain
    if (previousCheckout === undefined) delete process.env.RATTORNEY_GUARD_CHECKOUT
    else process.env.RATTORNEY_GUARD_CHECKOUT = previousCheckout
  })

  // 1. A write in the primary checkout is refused.
  const blocked = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "write",
    path: join(repo, "src", "foo.ts"),
  })
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].kind, "refuse")
  if (blocked[0].kind === "refuse") {
    assert.match(blocked[0].reason, /primary checkout/)
    assert.match(blocked[0].reason, /RATTORNEY_GUARD_CHECKOUT=off/)
  }

  // 2. A write in a worktree passes - that checkout has an index and a token of its own.
  const wtAllowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_worktree",
    tool: "write",
    path: join(linked, "src", "bar.ts"),
  })
  assert.equal(wtAllowed.some((a) => a.kind === "refuse"), false)

  // 3. The landing stays possible: the landing command writes no path inside the checkout.
  const landingAllowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "shell",
    command: "rattorney land --request req-1",
  })
  assert.equal(landingAllowed.some((a) => a.kind === "refuse"), false)

  // 4. The declared exception lifts the guard.
  process.env.RATTORNEY_GUARD_CHECKOUT = "off"
  const exceptionAllowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "write",
    path: join(repo, "src", "foo.ts"),
  })
  assert.equal(exceptionAllowed.some((a) => a.kind === "refuse"), false)

  // 5. The file of a checkout switches that checkout alone.
  delete process.env.RATTORNEY_GUARD_CHECKOUT
  writeFileSync(join(readWorktreeFacts(repo)!.gitDir, "rattorney-guard-checkout"), "block\n")
  const fileBlocked = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "write",
    path: join(repo, "src", "foo.ts"),
  })
  assert.equal(fileBlocked.some((a) => a.kind === "refuse"), true)

  // The worktree of the same repository keeps its own switch: the default warns, it does not refuse.
  const otherAllowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_worktree",
    tool: "write",
    path: join(linked, "src", "bar.ts"),
  })
  assert.equal(otherAllowed.some((a) => a.kind === "refuse"), false)
})

test("main-branch warning persists per session across cli-daemon tool respawns and clears on session.end", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-warned-main-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  const warningStateDir = join(tmp, "warning-state")
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  const prevMain = process.env.RATTORNEY_GUARD_MAIN
  const prevCheckout = process.env.RATTORNEY_GUARD_CHECKOUT
  process.env.RATTORNEY_GUARD_MAIN = "warn"
  process.env.RATTORNEY_GUARD_CHECKOUT = "off"
  t.after(() => {
    if (prevMain === undefined) delete process.env.RATTORNEY_GUARD_MAIN
    else process.env.RATTORNEY_GUARD_MAIN = prevMain
    if (prevCheckout === undefined) delete process.env.RATTORNEY_GUARD_CHECKOUT
    else process.env.RATTORNEY_GUARD_CHECKOUT = prevCheckout
  })

  const makeTool = () => createSessionContractTool({ engine, store, defaultCwd: repo, warningStateDir })

  for (const sessionId of ["ses_respawn", "ses_other"]) {
    await makeTool().handle({
      kind: "prompt",
      ide: "claude-code",
      sessionId,
      prompt: "Edit a file on main.",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    const reading = await engine.recordReading({
      session: sessionId,
      requests: [{ "requested-action": "edit a file", "expected-result": "file updated" }],
    })
    assert.equal(reading.ok, true)
  }

  // First tool instance emits the main-branch warning once for ses_respawn.
  const first = await makeTool().handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses_respawn",
    cwd: repo,
    tool: "Edit",
    path: join(repo, "src", "a.ts"),
  })
  assert.equal(first.filter((a) => a.kind === "say").length, 1, "first write on main must emit warning")

  // Brand-new tool instance (simulating cli-daemon respawn) must NOT emit a duplicate warning for ses_respawn.
  const respawned = await makeTool().handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses_respawn",
    cwd: repo,
    tool: "Edit",
    path: join(repo, "src", "b.ts"),
  })
  assert.equal(respawned.filter((a) => a.kind === "say").length, 0, "respawned daemon must not repeat main warning")

  // A different session still gets its own first warning.
  const other = await makeTool().handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses_other",
    cwd: repo,
    tool: "Edit",
    path: join(repo, "src", "c.ts"),
  })
  assert.equal(other.filter((a) => a.kind === "say").length, 1, "other session must still receive its warning")

  // Ending ses_respawn clears its persisted warning marker cleanly.
  await makeTool().handle({
    kind: "session.end",
    ide: "claude-code",
    sessionId: "ses_respawn",
    reason: "exit",
  })
  const afterEnd = await makeTool().handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses_respawn",
    cwd: repo,
    tool: "Edit",
    path: join(repo, "src", "d.ts"),
  })
  assert.equal(afterEnd.filter((a) => a.kind === "say").length, 1, "warning marker clears on session.end")
})
