import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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
    JSON.stringify({ copy_dirs: [], link_dirs: ["06_agents_working_directory"], isolated_branches: [] }, null, 2),
  )
}

test("SRQ-RAT-075: primary-checkout guard exempts pulling main while refusing non-main pulls and pulls on non-main branches", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-primary-pull-main-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store, defaultCwd: repo })
  await tool.handle({ kind: "session.start", ide: "antigravity", sessionId: "ses_pull_main", cwd: repo })
  await tool.handle({
    kind: "prompt",
    ide: "antigravity",
    sessionId: "ses_pull_main",
    cwd: repo,
    prompt: "pull main",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await engine.recordReading({
    session: "ses_pull_main",
    facts: "sync",
    requests: [{ "requested-action": "pull main", "expected-result": "main updated" }],
  })

  for (const command of [
    "git pull",
    "git pull --ff-only origin main",
    `wsl -e bash -lc "cd ${repo} && git pull --ff-only origin main"`,
  ]) {
    const res = await tool.handle({
      kind: "tool.before",
      ide: "antigravity",
      sessionId: "ses_pull_main",
      cwd: repo,
      tool: "run_command",
      command,
    })
    assert.deepEqual(res, [], `expected "${command}" on main to be allowed`)
  }

  for (const command of [
    "git pull origin feature",
    "git pull --ff-only origin main && rm README.md",
  ]) {
    const res = await tool.handle({
      kind: "tool.before",
      ide: "antigravity",
      sessionId: "ses_pull_main",
      cwd: repo,
      tool: "run_command",
      command,
    })
    assert.equal(res[0]?.kind, "refuse", `expected "${command}" to be refused`)
  }

  execFileSync("git", ["-C", repo, "checkout", "-b", "feature/other"], { stdio: "ignore" })
  const toolOnFeature = createSessionContractTool({ engine, store, defaultCwd: repo })
  for (const command of ["git pull", "git pull --ff-only origin main"]) {
    const res = await toolOnFeature.handle({
      kind: "tool.before",
      ide: "antigravity",
      sessionId: "ses_pull_main",
      cwd: repo,
      tool: "run_command",
      command,
    })
    assert.equal(res[0]?.kind, "refuse", `expected "${command}" on feature/other to be refused`)
  }
})
