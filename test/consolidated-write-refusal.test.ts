import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { LogEvent, LogSink, Logger } from "@cmoniq/cmoniq-logging"
import { createLogger } from "@cmoniq/cmoniq-logging"
import { writeFocus, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { recordRequirementSearch } from "../src/adapters/requirement-turn.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { writeTaskFocusLock } from "../src/core/task-focus.js"
import { WorkEngine } from "../src/core/work-engine.js"
import {
  FOCUS_ADVISED,
  FOCUS_REFUSED,
  MAIN_GUARD_REFUSED,
  PRIMARY_CHECKOUT_REFUSED,
  REQUIREMENT_GATE_REFUSED,
  SCOPE_GATE_REFUSED,
  WRITE_GATE_REFUSED,
} from "../src/logging/events.js"
import { closeLogger, setLogger } from "../src/logging/logger.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { handleRattorneyMcpRequest, type JsonRpcResponse, type RattorneyMcpDeps } from "../src/index.js"
import { publishCatalog } from "./seed-focus-catalog.js"
import { makeRepo } from "./worktree-helpers.js"

/** Declare `.rattorney/worktree.json` so primary-checkout guard defaults to `block`. */
function declareWorktreeConfig(repo: string): void {
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: ["06_agents_working_directory"], isolated_branches: [] }, null, 2),
    "utf8",
  )
}

/** Seed an isolated ability catalog + optional Reqcoon project registry in `dir`. */
function makeFocusAndReqcoonEnv(
  dir: string,
  options?: { readonly reqcoon?: boolean },
): NodeJS.ProcessEnv {
  const machine = publishCatalog(
    dir,
    ["target:demo-app", "domain:general-development", "domain:testing-and-reliability"],
    { "batch-implement": ["domain:general-development"] },
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...machine,
    RATTORNEY_CONTRACT_PUBLISH: "off",
  }
  if (options?.reqcoon) {
    const toolsFile = machine.CMONIQ_TOOLS_FILE
    writeFileSync(
      toolsFile,
      JSON.stringify({
        version: 1,
        tools: {
          rattorney: { package: "@cmoniq/cmoniq-rattorney", enabled: true },
          rizzstructions: { package: "@cmoniq/cmoniq-rizzstructions", enabled: true },
          reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true },
        },
      }),
      "utf8",
    )
  }
  return env
}

/** Capture structured LogEvents emitted through the global rattorney logger. */
async function withCapturedEvents(fn: (events: LogEvent[]) => Promise<void>): Promise<void> {
  const events: LogEvent[] = []
  const sink: LogSink = {
    name: "consolidated-refusal-capture",
    minLevel: "DEBUG",
    write(event: LogEvent): void {
      events.push(event)
    },
  }
  const logger = createLogger({
    name: "rattorney",
    console: false,
    file: false,
    level: "DEBUG",
    sinks: [sink],
  })
  setLogger(logger)
  try {
    await fn(events)
  } finally {
    closeLogger()
  }
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>, id = 1): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse | null
  const result = res?.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ""
}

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

test("consolidates missing reading and worktree into one refusal without focus hard-block, then passes on first retry", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-consolidate-3-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const env = makeFocusAndReqcoonEnv(tmp)

  await withCapturedEvents(async (events) => {
    for (const ide of ["opencode", "claude-code", "antigravity"] as const satisfies readonly AgenticIde[]) {
      events.splice(0)
      const sessionId = `ses-consolidate-${ide}`
      const store = new MemoryStore()
      const work = new WorkEngine(store, undefined, { env })
      const engine = new RequestContractEngine(store, work)
      const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: sessionId, env, warn: () => {} }
      const tool = createSessionContractTool({
        engine,
        store,
        defaultCwd: repo,
        focusEnv: env,
        features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
        publishContract: async () => {},
      })

      await tool.handle({
        kind: "prompt",
        ide,
        sessionId,
        cwd: repo,
        prompt: "Refactor refusal evaluation",
        origin: "user",
        marks: [],
        ideDetails: {},
        sources: {},
      })

      // Single write attempt with reading, worktree, and optional focus all missing.
      const refused = await tool.handle({
        kind: "tool.before",
        ide,
        sessionId,
        cwd: repo,
        tool: "edit_file",
        path: join(repo, "src", "app.ts"),
      })
      assert.equal(refused.length, 1, `${ide}: returns one consolidated refusal`)
      assert.equal(refused[0]?.kind, "refuse")
      if (refused[0]?.kind === "refuse") {
        // Primary cause: missing reading.
        assert.match(refused[0].reason, /read_request/)
        assert.match(refused[0].reason, new RegExp(`Session id for MCP/CLI calls: ${sessionId}`))
        // Additional independent hard remedy: primary checkout / worktree (optional focus is advisory, not a refusal).
        assert.match(refused[0].reason, /Additional independent remedies also required/)
        assert.match(refused[0].reason, /\[Worktree \/ primary checkout\]/)
        assert.match(refused[0].reason, /create_session_worktree/)
        assert.doesNotMatch(refused[0].reason, /\[Session focus\]/)
      }

      // Structured refusal telemetry from t-9a3c93 is emitted with distinct dedup_ids; zero FOCUS_REFUSED or FOCUS_ADVISED during refusal.
      const record = await engine.governingRecord(sessionId)
      assert.ok(record)
      const writeEvt = events.find((e) => e.event === WRITE_GATE_REFUSED)
      const checkoutEvt = events.find((e) => e.event === PRIMARY_CHECKOUT_REFUSED)
      assert.equal(writeEvt?.fields?.work_key, record.id)
      assert.equal(checkoutEvt?.fields?.work_key, record.id)
      assert.notEqual(writeEvt?.fields?.dedup_id, checkoutEvt?.fields?.dedup_id)
      assert.equal(events.some((e) => e.event === FOCUS_REFUSED), false)
      assert.equal(events.some((e) => e.event === FOCUS_ADVISED), false)

      // Apply reading + atomic focus + session worktree and retry once.
      const readOut = await callMcp(mcpDeps, "read_request", {
        session: sessionId,
        focus: { profile: "batch-implement" },
        requests: [
          {
            title: "Refactor refusals",
            "requested-action": "Consolidate write refusals",
            "expected-result": "One refusal names all remedies",
          },
        ],
      })
      assert.match(readOut, /reading is on record/)
      const wt = createSessionWorktree({ repoRoot: repo, sessionId })
      assert.equal(wt.declared, true)

      const allowed = await tool.handle({
        kind: "tool.before",
        ide,
        sessionId,
        cwd: wt.path,
        tool: "edit_file",
        path: join(wt.path, "src", "app.ts"),
      })
      assert.deepEqual(allowed, [], `${ide}: write passes on the first retry after applying remedies`)
    }
  })
})

test("consolidates requirement coverage, main branch, and scope conflict alongside reading", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-consolidate-all-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const prevReqDir = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "req-search")
  t.after(() => {
    if (prevReqDir === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = prevReqDir
  })

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  mkdirSync(join(repo, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(repo, "demo", "src"), { recursive: true })
  writeFileSync(
    join(repo, ".reqcoon", "projects", "demo.json"),
    JSON.stringify({ system: { id: "demo", prefix: "DEM" }, coverage: { tracked_impl: ["demo/src"] } }) + "\n",
    "utf8",
  )
  const env = makeFocusAndReqcoonEnv(tmp, { reqcoon: true })

  await withCapturedEvents(async (events) => {
    const sessionId = "ses-all-gates"
    const store = new MemoryStore()
    const work = new WorkEngine(store, undefined, { env })
    const engine = new RequestContractEngine(store, work)
    const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: sessionId, env, warn: () => {} }
    const tool = createSessionContractTool({
      engine,
      store,
      defaultCwd: repo,
      focusEnv: env,
      guardMode: () => "block",
      features: { ...DEFAULT_FEATURES, reqcoonLookup: true },
      publishContract: async () => {},
    })

    await tool.handle({
      kind: "prompt",
      ide: "opencode",
      sessionId,
      cwd: repo,
      prompt: "Update demo",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })

    const refused = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId,
      cwd: repo,
      tool: "edit_file",
      path: join(repo, "demo", "src", "app.ts"),
    })
    assert.equal(refused.length, 1)
    assert.equal(refused[0]?.kind, "refuse")
    if (refused[0]?.kind === "refuse") {
      assert.match(refused[0].reason, /read_request/)
      assert.match(refused[0].reason, /\[Main branch\]/)
      assert.match(refused[0].reason, /\[Worktree \/ primary checkout\]/)
      assert.match(refused[0].reason, /\[Requirement coverage\]/)
      assert.match(refused[0].reason, /reqcoon search --project demo/)
      assert.doesNotMatch(refused[0].reason, /\[Session focus\]/)
    }
    assert.ok(events.some((e) => e.event === WRITE_GATE_REFUSED))
    assert.ok(events.some((e) => e.event === MAIN_GUARD_REFUSED))
    assert.ok(events.some((e) => e.event === PRIMARY_CHECKOUT_REFUSED))
    assert.ok(events.some((e) => e.event === REQUIREMENT_GATE_REFUSED))
    assert.equal(events.some((e) => e.event === FOCUS_REFUSED), false)

    // Apply all remedies: requirement search, reading + focus, and session worktree.
    recordRequirementSearch(sessionId, { query: "demo", matches: 1, projects: ["demo"] })
    const readOut = await callMcp(mcpDeps, "read_request", {
      session: sessionId,
      focus: { profile: "batch-implement" },
      requests: [
        {
          title: "Update demo",
          "requested-action": "Edit demo/src/app.ts",
          "expected-result": "demo/src/app.ts updated and verified",
        },
      ],
    })
    assert.match(readOut, /reading is on record/)
    const wt = createSessionWorktree({ repoRoot: repo, sessionId })

    const allowed = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId,
      cwd: wt.path,
      tool: "edit_file",
      path: join(wt.path, "demo", "src", "app.ts"),
    })
    assert.deepEqual(allowed, [])
  })

  // Independent same-checkout scope conflict is also consolidated when checkout guard is off.
  await withCapturedEvents(async (events) => {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    const tool = createSessionContractTool({
      engine,
      store,
      defaultCwd: "/shared-repo",
      resolveFacts: () => ({
        repoRoot: "/shared-repo",
        repoCommon: "/shared-repo/.git",
        gitDir: "/shared-repo/.git/worktrees/shared",
        branch: "feat/shared",
        isPrimaryCheckout: false,
      }),
      guardMode: () => "off",
      checkoutGuardMode: () => "off",
      focusEnv: env,
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    })

    await engine.recordPrompt({ session: "ses-holder", prompt: "holder work", repo: "/shared-repo" })
    await engine.recordReading({
      session: "ses-holder",
      requests: [{ "requested-action": "edit a", "expected-result": "done" }],
    })
    await engine.recordWrittenPaths("ses-holder", ["src/contested.ts"])

    await engine.recordPrompt({ session: "ses-contender", prompt: "contender work", repo: "/shared-repo" })
    const refused = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "ses-contender",
      tool: "edit_file",
      path: "/shared-repo/src/contested.ts",
    })
    assert.equal(refused[0]?.kind, "refuse")
    if (refused[0]?.kind === "refuse") {
      assert.match(refused[0].reason, /read_request/)
      assert.match(refused[0].reason, /\[Scope conflict\]/)
      assert.match(refused[0].reason, /src\/contested\.ts/)
      assert.doesNotMatch(refused[0].reason, /\[Session focus\]/)
    }
    const scopeEvt = events.find((e) => e.event === SCOPE_GATE_REFUSED)
    assert.ok(scopeEvt)
    assert.equal(JSON.stringify(scopeEvt.fields ?? {}).includes("ses-holder"), false)
  })
})

test("no speculative checks: respects carriable focus, taskFocus locks, work-tool/scratch exemptions, and single-gate formatting", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-no-speculate-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const env = makeFocusAndReqcoonEnv(tmp)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: repo,
    focusEnv: env,
    features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
  })

  // 1. Existing carriable target/domain focus from prior turn is NOT speculatively flagged before read_request.
  await engine.recordPrompt({ session: "ses-carry", prompt: "Follow-up", repo })
  writeFocus(
    "ses-carry",
    { requests: ["prev_r1"], abilities: ["target:demo-app", "domain:general-development"], setAt: 1, toolCalls: 0 },
    env,
  )
  const carryRefused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-carry",
    cwd: repo,
    tool: "edit_file",
    path: join(repo, "src", "a.ts"),
  })
  assert.equal(carryRefused[0]?.kind, "refuse")
  if (carryRefused[0]?.kind === "refuse") {
    assert.match(carryRefused[0].reason, /read_request/)
    assert.match(carryRefused[0].reason, /\[Worktree \/ primary checkout\]/)
    assert.doesNotMatch(carryRefused[0].reason, /\[Session focus\]/, "carriable focus must not trigger speculative focus refusal")
  }

  // 2. Non-carriable focus (`none: true`, empty abilities) is also NOT hard-refused before read_request (advisory only after reading).
  await engine.recordPrompt({ session: "ses-none-prev", prompt: "Follow-up", repo })
  writeFocus("ses-none-prev", { requests: ["prev_r1"], abilities: [], setAt: 1, toolCalls: 0 }, env)
  const staleRefused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-none-prev",
    cwd: repo,
    tool: "edit_file",
    path: join(repo, "src", "a.ts"),
  })
  assert.equal(staleRefused[0]?.kind, "refuse")
  if (staleRefused[0]?.kind === "refuse") {
    assert.match(staleRefused[0].reason, /read_request/)
    assert.match(staleRefused[0].reason, /\[Worktree \/ primary checkout\]/)
    assert.doesNotMatch(staleRefused[0].reason, /\[Session focus\]/)
  }

  // 3. Active SRQ-RAT-182 taskFocusLock is NOT flagged as missing focus.
  await engine.recordPrompt({ session: "ses-locked", prompt: "Task step", repo })
  writeTaskFocusLock(
    "ses-locked",
    { taskId: "task:1", stepIndex: 1, stepLabel: "Build", requiredAbilities: ["domain:general-development"] },
    env,
  )
  const lockedRefused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-locked",
    cwd: repo,
    tool: "edit_file",
    path: join(repo, "src", "a.ts"),
  })
  assert.equal(lockedRefused[0]?.kind, "refuse")
  if (lockedRefused[0]?.kind === "refuse") {
    assert.doesNotMatch(lockedRefused[0].reason, /\[Session focus\]/)
  }

  // 4. Rattorney work tools stay exempt from worktree and focus gates (single-gate refusal preserves exact wording).
  await engine.recordPrompt({ session: "ses-worktool", prompt: "Create task", repo })
  const workToolRefused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-worktool",
    cwd: repo,
    tool: "mcp__rattorney__create_task",
    input: { title: "Follow-up task" },
  })
  assert.equal(workToolRefused[0]?.kind, "refuse")
  if (workToolRefused[0]?.kind === "refuse") {
    assert.match(workToolRefused[0].reason, /read_request/)
    assert.doesNotMatch(workToolRefused[0].reason, /Additional independent remedies/)
    assert.doesNotMatch(workToolRefused[0].reason, /create_session_worktree/)
    assert.doesNotMatch(workToolRefused[0].reason, /focus_work/)
  }

  // 5. Scratch /tmp-only Bash write stays exempt from focus gate even when reading is missing.
  await engine.recordPrompt({ session: "ses-scratch", prompt: "Check snippet", repo })
  const scratchRefused = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ses-scratch",
    cwd: repo,
    tool: "Bash",
    command: "echo 'x' > /tmp/rattorney-scratch-consolidate.txt",
  })
  assert.equal(scratchRefused[0]?.kind, "refuse")
  if (scratchRefused[0]?.kind === "refuse") {
    assert.match(scratchRefused[0].reason, /read_request/)
    assert.doesNotMatch(scratchRefused[0].reason, /\[Session focus\]/)
    assert.doesNotMatch(scratchRefused[0].reason, /\[Worktree \/ primary checkout\]/)
  }
})

test("zero side effects during diagnosis: deferred warnings and overlap advisories fire on the first allowed write", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-no-side-effects-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const env = makeFocusAndReqcoonEnv(tmp)

  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })
  const engine = new RequestContractEngine(store, work)

  // Another session touches src/shared.ts in a sibling worktree -> produces an overlap advisory (not a hard block).
  await engine.recordPrompt({
    session: "ses-sibling",
    prompt: "sibling work",
    repo: "/repo/.worktrees/sibling",
    repoCommon: "/repo/.git",
    branch: "session/sibling",
  })
  await engine.recordReading({
    session: "ses-sibling",
    requests: [{ "requested-action": "edit shared", "expected-result": "done" }],
  })
  await engine.recordWrittenPaths("ses-sibling", ["src/shared.ts"])

  // Current session runs in primary checkout on main with warn-only guards, missing reading and focus.
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/repo",
    focusEnv: env,
    resolveFacts: () => ({
      repoRoot: "/repo",
      repoCommon: "/repo/.git",
      gitDir: "/repo/.git",
      branch: "main",
      isPrimaryCheckout: true,
    }),
    guardMode: () => "warn",
    checkoutGuardMode: () => "warn",
    features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
  })

  await engine.recordPrompt({
    session: "ses-warn",
    prompt: "edit shared",
    repo: "/repo",
    repoCommon: "/repo/.git",
    branch: "main",
  })

  // Refused (missing reading + missing focus): must NOT consume main/checkout warnings or overlap advisory.
  const refused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-warn",
    tool: "edit_file",
    path: "/repo/src/shared.ts",
  })
  assert.equal(refused.length, 1)
  assert.equal(refused[0]?.kind, "refuse")

  // Now satisfy reading and focus -> all three deferred `say` notices (main warn, checkout warn, overlap advisory) appear!
  const reading = await engine.recordReading({
    session: "ses-warn",
    requests: [{ "requested-action": "edit shared", "expected-result": "done" }],
  })
  writeFocus("ses-warn", { requests: [reading.raisedIds![0]], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 }, env)

  const allowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-warn",
    tool: "edit_file",
    path: "/repo/src/shared.ts",
  })
  const sayTexts = allowed.filter((a): a is Extract<typeof a, { kind: "say" }> => a.kind === "say").map((a) => a.text)
  assert.ok(sayTexts.some((text) => text.includes("directly onto `main`")), "main-branch warning was not consumed during refusal")
  assert.ok(sayTexts.some((text) => text.includes("primary checkout")), "checkout warning was not consumed during refusal")
  assert.ok(sayTexts.some((text) => text.includes("another open worktree")), "scope advisory was not consumed during refusal")
})

test("session isolation and live re-check on retry: other session state never leaks or unlocks, partial fixes re-evaluate live", async (t) => {
  withCleanGuardEnv(t)
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-isolation-retry-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const repo = makeRepo(tmp, "repo")
  declareWorktreeConfig(repo)
  const env = makeFocusAndReqcoonEnv(tmp)

  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })
  const engine = new RequestContractEngine(store, work)
  const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: "ses-mine", env, warn: () => {} }

  // Another session has everything satisfied AND a same-checkout claim on src/app.ts in primary checkout.
  const otherWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses-other-secret" })
  await engine.recordPrompt({ session: "ses-other-secret", prompt: "secret other work", repo })
  const otherRead = await engine.recordReading({
    session: "ses-other-secret",
    requests: [{ "requested-action": "other work", "expected-result": "done" }],
  })
  await engine.recordWrittenPaths("ses-other-secret", ["src/app.ts"])
  writeFocus(
    "ses-other-secret",
    { requests: [otherRead.raisedIds![0]], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 },
    env,
  )
  writeTaskFocusLock(
    "ses-other-secret",
    { taskId: "task:other-secret", stepIndex: 1, stepLabel: "Other", requiredAbilities: ["domain:general-development"] },
    env,
  )

  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: repo,
    focusEnv: env,
    features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
  })
  await engine.recordPrompt({ session: "ses-mine", prompt: "my work", repo })

  // Attempt 1: reading and worktree missing (focus is advisory-only); must leak NOTHING from ses-other-secret.
  const attempt1 = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-mine",
    cwd: repo,
    tool: "edit_file",
    path: join(repo, "src", "app.ts"),
  })
  assert.equal(attempt1[0]?.kind, "refuse")
  if (attempt1[0]?.kind === "refuse") {
    assert.match(attempt1[0].reason, /read_request/)
    assert.match(attempt1[0].reason, /create_session_worktree/)
    assert.doesNotMatch(attempt1[0].reason, /\[Session focus\]/)
    assert.equal(attempt1[0].reason.includes("ses-other-secret"), false, "must not leak other session id")
    assert.equal(attempt1[0].reason.includes(otherWt.path), false, "must not leak other session worktree path")
    assert.equal(attempt1[0].reason.includes(otherRead.raisedIds![0]), false, "must not leak other session request id")
    assert.equal(attempt1[0].reason.includes("task:other-secret"), false, "must not leak other session task id")
  }

  // Apply reading and worktree (deliberately omitting focus) -> live retry ALLOWS write with one-time focus advisory (not refusal).
  await callMcp(mcpDeps, "read_request", {
    session: "ses-mine",
    requests: [{ title: "My work", "requested-action": "edit app.ts", "expected-result": "edited" }],
  })
  const myWt = createSessionWorktree({ repoRoot: repo, sessionId: "ses-mine" })

  const attempt2 = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-mine",
    cwd: myWt.path,
    tool: "edit_file",
    path: join(myWt.path, "src", "app.ts"),
  })
  assert.equal(attempt2.length, 1)
  assert.equal(attempt2[0]?.kind, "say")
  if (attempt2[0]?.kind === "say") {
    assert.match(attempt2[0].text, /Focus advisory:/)
    assert.match(attempt2[0].text, /focus_work/)
  }

  // Repeat edit without setting focus -> deduplicated (no second advisory).
  const attempt2b = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-mine",
    cwd: myWt.path,
    tool: "edit_file",
    path: join(myWt.path, "src", "app.ts"),
  })
  assert.deepEqual(attempt2b, [])

  // Apply focus -> retry passes cleanly on the live state.
  await callMcp(mcpDeps, "focus_work", { session: "ses-mine", profile: "batch-implement" }, 2)
  const attempt3 = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses-mine",
    cwd: myWt.path,
    tool: "edit_file",
    path: join(myWt.path, "src", "app.ts"),
  })
  assert.deepEqual(attempt3, [], "write passes silently once focus is set")
})

test("preserves SRQ-RAT-017 store-outage fail-open and throwing-logger resilience during consolidated evaluation", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-failopen-consol-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const env = makeFocusAndReqcoonEnv(tmp)

  // 1. Store unreachable before any refusal -> fails open (SRQ-RAT-017).
  const failOpens: string[] = []
  const store1 = new MemoryStore()
  const engine1 = new RequestContractEngine(store1, new WorkEngine(store1))
  engine1.checkGate = async () => {
    throw new Error("store unreachable")
  }
  const tool1 = createSessionContractTool({
    engine: engine1,
    store: store1,
    defaultCwd: "/repo",
    focusEnv: env,
    guardMode: () => "block",
    checkoutGuardMode: () => "block",
    onFailOpen: (where) => failOpens.push(where),
  })
  assert.deepEqual(
    await tool1.handle({ kind: "tool.before", ide: "antigravity", sessionId: "s-outage", tool: "edit_file", path: "/repo/a.ts" }),
    [],
  )
  assert.deepEqual(failOpens, ["execute.before"])

  // 2. Transient store error in secondary scope check after write_gate already refused -> preserves primary refusal.
  const secondaryFailOpens: string[] = []
  const store2 = new MemoryStore()
  const engine2 = new RequestContractEngine(store2, new WorkEngine(store2))
  await engine2.recordPrompt({ session: "s-partial", prompt: "edit a", repo: "/repo" })
  engine2.checkScope = async () => {
    throw new Error("transient scope store timeout")
  }
  const tool2 = createSessionContractTool({
    engine: engine2,
    store: store2,
    defaultCwd: "/repo",
    focusEnv: env,
    resolveFacts: () => ({
      repoRoot: "/repo",
      repoCommon: "/repo/.git",
      gitDir: "/repo/.git/worktrees/feat",
      branch: "feat/x",
      isPrimaryCheckout: false,
    }),
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    onFailOpen: (where) => secondaryFailOpens.push(where),
  })
  const partialRefusal = await tool2.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s-partial",
    tool: "edit_file",
    path: "/repo/src/a.ts",
  })
  assert.equal(partialRefusal[0]?.kind, "refuse")
  if (partialRefusal[0]?.kind === "refuse") {
    assert.match(partialRefusal[0].reason, /read_request/)
    assert.doesNotMatch(partialRefusal[0].reason, /\[Session focus\]/)
  }
  assert.deepEqual(secondaryFailOpens, ["execute.before"])

  // 3. Throwing logger never turns a refusal into a fail-open allow and never breaks an allowed focus advisory.
  const throwingLogger = {
    warn(): void {
      throw new Error("logger write error")
    },
    info(): void {
      throw new Error("logger write error")
    },
    close(): void {},
  } as unknown as Logger
  setLogger(throwingLogger)
  try {
    const store3 = new MemoryStore()
    const engine3 = new RequestContractEngine(store3, new WorkEngine(store3))
    await engine3.recordPrompt({ session: "s-log-throw", prompt: "edit a", repo: "/repo" })
    const tool3 = createSessionContractTool({
      engine: engine3,
      store: store3,
      defaultCwd: "/repo",
      focusEnv: env,
      resolveFacts: () => ({
        repoRoot: "/repo",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git/worktrees/feat",
        branch: "feat/x",
        isPrimaryCheckout: false,
      }),
      guardMode: () => "off",
      checkoutGuardMode: () => "off",
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    })
    const refusedWithThrowingLogger = await tool3.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-log-throw",
      tool: "edit_file",
      path: "/repo/src/a.ts",
    })
    assert.equal(refusedWithThrowingLogger[0]?.kind, "refuse")
    if (refusedWithThrowingLogger[0]?.kind === "refuse") {
      assert.match(refusedWithThrowingLogger[0].reason, /read_request/)
    }

    await engine3.recordReading({
      session: "s-log-throw",
      requests: [{ "requested-action": "edit a", "expected-result": "edited" }],
    })
    const advisedWithThrowingLogger = await tool3.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-log-throw",
      tool: "edit_file",
      path: "/repo/src/a.ts",
    })
    assert.equal(advisedWithThrowingLogger[0]?.kind, "say")
  } finally {
    closeLogger()
  }
})
