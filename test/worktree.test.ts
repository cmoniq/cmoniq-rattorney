import { detachedFacts, linkedFacts, makeRepo, makeWorktree, primaryFacts } from "./worktree-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOpenCodeToolHost } from "@cmoniq/cmoniq-ide-adapter"
import { checkoutGuardVerdict, createSessionContractTool, guardVerdict, isMainCheckout, MemoryStore, parseGuardMode, readIsolatedBranches, readWorktreeFacts, RequestContractEngine, resolveCheckoutGuardMode, resolveGuardMode } from "../src/index.js"

// --- worktree.test.ts ---
{
test("the guard mode comes from the environment, the local and the global configuration, in that order", () => {
  assert.equal(resolveGuardMode({}), "off")
  assert.equal(resolveGuardMode({ env: "block" }), "block")
  assert.equal(resolveGuardMode({ env: " BLOCK " }), "block")
  // An unknown value is ignored, not a mode of its own.
  assert.equal(resolveGuardMode({ env: "nonsense", local: "warn" }), "warn")
  assert.equal(resolveGuardMode({ local: "warn", global: "block" }), "warn")
  assert.equal(resolveGuardMode({ global: "block" }), "block")
  assert.equal(parseGuardMode("nonsense"), undefined)
  assert.equal(parseGuardMode(undefined), undefined)
})

test("the guard holds back writes on `main` in the primary checkout, and only there", () => {
  assert.equal(isMainCheckout(primaryFacts), true)
  assert.equal(isMainCheckout(linkedFacts), false)
  assert.equal(isMainCheckout(detachedFacts), false)

  // The shipped default lets every write pass.
  assert.equal(guardVerdict(primaryFacts, "off").action, "allow")

  const warn = guardVerdict(primaryFacts, "warn")
  assert.equal(warn.action, "warn")
  assert.match(warn.reason ?? "", /main/)

  const block = guardVerdict(primaryFacts, "block")
  assert.equal(block.action, "block")
  assert.match(block.reason ?? "", /main/)

  // A worktree is isolated already, and a detached worktree names no branch at all.
  assert.equal(guardVerdict(linkedFacts, "block").action, "allow")
  assert.equal(guardVerdict(detachedFacts, "block").action, "allow")
})

test("the facts of a checkout tell the primary checkout from a linked worktree", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-worktree-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  const linked = makeWorktree(repo, tmp, "linked", "feature")
  const detached = makeWorktree(repo, tmp, "detached")

  const primary = readWorktreeFacts(repo)!
  assert.equal(primary.isPrimaryCheckout, true)
  assert.equal(primary.branch, "main")
  assert.equal(primary.repoRoot, repo)

  const linkedFactsReal = readWorktreeFacts(linked)!
  assert.equal(linkedFactsReal.isPrimaryCheckout, false)
  assert.equal(linkedFactsReal.branch, "feature")
  // The worktrees share the common directory of the repository.
  assert.equal(linkedFactsReal.repoCommon, primary.repoCommon)
  assert.notEqual(linkedFactsReal.repoRoot, primary.repoRoot)

  // A worktree of OpenCode is a detached HEAD - it names no branch.
  assert.equal(readWorktreeFacts(detached)!.branch, "HEAD")
})

test("the scope check blocks in the same checkout and advises across worktrees", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-worktree-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  const linked = makeWorktree(repo, tmp, "linked", "feature")
  mkdirSync(join(repo, ".config"), { recursive: true })
  writeFileSync(join(repo, ".config", "worktree-isolated-branches"), "# isolated\nisolated-work\n")

  const primary = readWorktreeFacts(repo)!
  const worktree = readWorktreeFacts(linked)!
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // A session in the primary checkout claims a path.
  await engine.recordPrompt({
    session: "ses_primary",
    prompt: "Edit foo.",
    repo: primary.repoRoot,
    branch: primary.branch,
    repoCommon: primary.repoCommon,
  })
  await engine.recordReading({
    session: "ses_primary",
    requests: [{ "requested-action": "edit foo", "expected-result": "foo edited" }],
  })
  await engine.recordWrittenPaths("ses_primary", ["src/foo.ts"])

  // Another session in the same checkout shares the files - the claim blocks the write.
  const same = await engine.checkScope({
    session: "ses_same",
    repo: primary.repoRoot,
    repoCommon: primary.repoCommon,
    paths: ["src/foo.ts"],
  })
  assert.equal(same.hard.length, 1)
  assert.equal(same.hard[0].path, "src/foo.ts")
  assert.equal(same.advisory.length, 0)

  // A session in another worktree of the same repository works on separate files - it advises.
  const across = await engine.checkScope({
    session: "ses_worktree",
    repo: worktree.repoRoot,
    repoCommon: worktree.repoCommon,
    paths: ["src/foo.ts"],
  })
  assert.equal(across.hard.length, 0)
  assert.equal(across.advisory.length, 1)
  assert.equal(across.advisory[0].path, "src/foo.ts")
  assert.equal(across.advisory[0].branch, "main")

  // A session of another repository is nobody's business.
  const elsewhere = await engine.checkScope({
    session: "ses_other",
    repo: "/somewhere/else",
    repoCommon: "/somewhere/else/.git",
    paths: ["src/foo.ts"],
  })
  assert.equal(elsewhere.hard.length, 0)
  assert.equal(elsewhere.advisory.length, 0)

  // A worktree of an isolated branch claims nothing - it neither blocks nor advises.
  await engine.recordPrompt({
    session: "ses_isolated",
    prompt: "Edit foo.",
    repo: worktree.repoRoot,
    branch: "isolated-work",
    repoCommon: worktree.repoCommon,
  })
  await engine.recordReading({
    session: "ses_isolated",
    requests: [{ "requested-action": "edit foo", "expected-result": "foo edited" }],
  })
  await engine.recordWrittenPaths("ses_isolated", ["src/bar.ts"])

  const isolated = await engine.checkScope({
    session: "ses_same",
    repo: primary.repoRoot,
    repoCommon: primary.repoCommon,
    paths: ["src/bar.ts"],
    isolatedBranches: readIsolatedBranches(primary.repoRoot),
  })
  assert.equal(isolated.hard.length, 0)
  assert.equal(isolated.advisory.length, 0)
})

test("the adapter guards `main` per session and advises about the overlaps of other worktrees", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-worktree-"))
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

  // Both sessions record a reading, so the request contract lets them write.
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

  // 1. On `main` in the primary checkout the guard refuses the write.
  const previousMode = process.env.RATTORNEY_GUARD_MAIN
  process.env.RATTORNEY_GUARD_MAIN = "block"
  t.after(() => {
    if (previousMode === undefined) delete process.env.RATTORNEY_GUARD_MAIN
    else process.env.RATTORNEY_GUARD_MAIN = previousMode
  })

  const blocked = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "write",
    path: join(repo, "src", "foo.ts"),
  })
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].kind, "refuse")
  if (blocked[0].kind === "refuse") assert.match(blocked[0].reason, /main/)

  // 2. In a worktree the guard stays quiet - the checkout is isolated already.
  const wtAllowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_worktree",
    tool: "write",
    path: join(linked, "src", "bar.ts"),
  })
  assert.equal(wtAllowed.some((a) => a.kind === "refuse"), false)

  // 3. In `warn` mode the write passes and the session is told once.
  process.env.RATTORNEY_GUARD_MAIN = "warn"
  const warned = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "write",
    path: join(repo, "src", "foo.ts"),
  })
  assert.equal(warned.some((a) => a.kind === "refuse"), false)
  assert.ok(warned.some((a) => a.kind === "say" && /main/.test(a.text)))

  // 4. A path the other checkout claims: the write stands, and the overlap is reported.
  process.env.RATTORNEY_GUARD_MAIN = "off"
  await tool.handle({
    kind: "tool.after",
    ide: "opencode",
    sessionId: "ses_primary",
    tool: "write",
    path: join(repo, "src", "shared.ts"),
    result: "",
  })
  const overlap = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_worktree",
    tool: "write",
    path: join(linked, "src", "shared.ts"),
  })
  assert.equal(overlap.some((a) => a.kind === "refuse"), false)
  assert.ok(
    overlap.some((a) => a.kind === "say" && /shared\.ts/.test(a.text)),
    "the overlap of the other worktree should be reported",
  )
})

test("the checkout guard warns in the primary checkout and leaves the worktrees alone", () => {
  // The mode comes from the environment, the file of the checkout and the repository, in that
  // order; an unknown value is no opinion, and the default of the guard is to warn.
  assert.equal(resolveCheckoutGuardMode({}), "warn")
  assert.equal(resolveCheckoutGuardMode({ env: "off" }), "off")
  assert.equal(resolveCheckoutGuardMode({ env: " BLOCK " }), "block")
  assert.equal(resolveCheckoutGuardMode({ env: "block", perCheckout: "warn" }), "block")
  assert.equal(resolveCheckoutGuardMode({ perCheckout: "block", config: "warn" }), "block")
  assert.equal(resolveCheckoutGuardMode({ config: "off" }), "off")
  assert.equal(resolveCheckoutGuardMode({ config: "nonsense" }), "warn")

  assert.equal(checkoutGuardVerdict(primaryFacts, "off").action, "allow")

  const warn = checkoutGuardVerdict(primaryFacts, "warn")
  assert.equal(warn.action, "warn")
  assert.match(warn.reason ?? "", /primary checkout/)
  // The notice names the way out - and says that the landing stays possible.
  assert.match(warn.reason ?? "", /rattorney worktree create/)
  assert.match(warn.reason ?? "", /rattorney land/)

  const block = checkoutGuardVerdict(primaryFacts, "block")
  assert.equal(block.action, "block")
  assert.match(block.reason ?? "", /RATTORNEY_GUARD_CHECKOUT=off/)

  // A worktree has an index and an approval token of its own.
  assert.equal(checkoutGuardVerdict(linkedFacts, "block").action, "allow")
  assert.equal(checkoutGuardVerdict(detachedFacts, "block").action, "allow")
})

test("the scope check keys the claim on the real file: one file, two checkouts, one block", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-realpath-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  const linked = makeWorktree(repo, tmp, "linked", "feature")
  // The shared results directory: one directory, two checkouts. The worktree reaches it
  // through a symlink, so both sessions write the same bytes.
  mkdirSync(join(repo, "shared"), { recursive: true })
  writeFileSync(join(repo, "shared", "result.txt"), "done\n")
  symlinkSync(join(repo, "shared"), join(linked, "shared"))

  const primary = readWorktreeFacts(repo)!
  const worktree = readWorktreeFacts(linked)!
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({
    session: "ses_primary",
    prompt: "Write the result.",
    repo: primary.repoRoot,
    branch: primary.branch,
    repoCommon: primary.repoCommon,
  })
  await engine.recordReading({
    session: "ses_primary",
    requests: [{ "requested-action": "write the result", "expected-result": "result written" }],
  })
  await engine.recordWrittenPaths("ses_primary", ["shared/result.txt"])

  // The worktree writes the same relative path - and it is the same file.
  const shared = await engine.checkScope({
    session: "ses_worktree",
    repo: worktree.repoRoot,
    repoCommon: worktree.repoCommon,
    paths: ["shared/result.txt"],
  })
  assert.equal(shared.hard.length, 1)
  assert.equal(shared.hard[0].path, "shared/result.txt")
  assert.equal(shared.hard[0].realPath, join(repo, "shared", "result.txt"))
  assert.equal(shared.advisory.length, 0)

  // The same file under another name: a claim that carries the absolute path of a file
  // outside the repository reaches the same bytes as the path of the worktree.
  const outside = join(tmp, "outside")
  mkdirSync(outside, { recursive: true })
  const outsideFile = join(outside, "result.txt")
  writeFileSync(outsideFile, "done\n")
  await engine.recordWrittenPaths("ses_primary", [outsideFile])

  const absolute = await engine.checkScope({
    session: "ses_other",
    repo: worktree.repoRoot,
    repoCommon: worktree.repoCommon,
    paths: [outsideFile],
  })
  assert.equal(absolute.hard.length, 1)
  assert.equal(absolute.hard[0].realPath, outsideFile)
})
}

// --- worktree-primary-guard.test.ts ---
{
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
}
