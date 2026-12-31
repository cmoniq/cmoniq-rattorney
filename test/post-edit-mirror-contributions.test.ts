import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"
import { rizzplayPath, writeStoredRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import { createContractPublisher } from "../src/adapters/contract-publisher.js"
import { evaluateWriteGates } from "../src/adapters/evaluate-write-gates.js"
import { evaluateSessionFocusWriteGate, validateReadingFocus } from "../src/adapters/session-focus-gate.js"
import { createSessionWarningStore } from "../src/adapters/session-warning-store.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { writeTaskFocusLock } from "../src/core/task-focus.js"
import {
  POST_EDIT_MIRROR_CONTRIBUTION_REF,
  buildContractContributionRequests,
  bundledRattorneyRizzplayPath,
  loadBundledContractContributionRefs,
} from "../src/guidance/contract-contributions.js"
import {
  compactPathLabel,
  evaluatePostEditMirrorGuidance,
  isFileOfRepository,
  writePostEditMirrorState,
} from "../src/guidance/post-edit-mirror-policy.js"
import { MemoryStore } from "../src/store/memory.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const RIZZSTRUCTIONS_DIST_ENTRY = resolve(THIS_DIR, "../../../rizzstructions/dist/src/index.js")
const RIZZSTRUCTIONS_ADHERENCE_SRC = resolve(THIS_DIR, "../../../rizzstructions/src/adherence")

function waitMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

test("post-edit-mirror-policy.ts: tracks repo-only files once per session, compacts same-turn repeats, isolates programs, and bounds long batches", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rat-mirror-policy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateDir = join(dir, "mirror-state")
  mkdirSync(join(dir, "repo-a/.git"), { recursive: true })
  mkdirSync(join(dir, "linked"), { recursive: true })
  writeFileSync(join(dir, "linked/.git"), "gitdir: ../repo-a/.git/worktrees/linked")

  const scratch = join(dir, "notes.txt")
  assert.equal(isFileOfRepository("src/invoice.ts"), true)
  assert.equal(isFileOfRepository(scratch), false)
  assert.equal(isFileOfRepository(join(dir, "repo-a/src/a.ts")), true)
  assert.equal(isFileOfRepository(join(dir, "linked/b.ts")), true)

  const longPath = ".worktrees/de59e91b-dbba-49d6-b0b9-db3500fb79cf/08_devOps_projects/rattorney/src/guidance/deep-file.ts"
  assert.ok(compactPathLabel(longPath).length <= 64)
  assert.equal(compactPathLabel(longPath), "…/src/guidance/deep-file.ts")

  const activeRequests = [{ meaning: "Fix totals", expectedResult: "totals match", phase: "working" }]

  // 1. Scratch file stays silent.
  const scratchDecision = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s1",
    paths: [scratch],
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-1",
    stateDir,
  })
  assert.equal(scratchDecision.action, "none")

  // 2. First repo file publishes full wording; saving revision 10 records in-flight path.
  const first = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s1",
    paths: [scratch, "src/invoice.ts"],
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-1",
    stateDir,
  })
  assert.equal(first.action, "publish")
  assert.equal(first.facts.prefix, "Accountability check")
  assert.deepEqual(first.facts.paths, ["src/invoice.ts"])
  assert.match(first.facts.question, /undo it/)
  writePostEditMirrorState("claude-code", "s1", { ...first.nextState, lastPublishedRevision: 10 }, undefined, stateDir)

  // 3. Re-evaluating same path stays silent.
  const dup = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s1",
    paths: [scratch, "src/invoice.ts"],
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-1",
    deliveredRevision: 10,
    stateDir,
  })
  assert.equal(dup.action, "none")
  writePostEditMirrorState("claude-code", "s1", dup.nextState, undefined, stateDir)

  // 4. Second repo file in SAME turn uses compact wording; file in NEXT turn restores full wording.
  const repeat = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s1",
    paths: ["src/invoice.ts", "src/tax.ts"],
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-1",
    deliveredRevision: 10,
    stateDir,
  })
  assert.equal(repeat.action, "publish")
  assert.equal(repeat.facts.prefix, "Post-edit check")
  assert.equal(repeat.facts.question, "Needed by an active request?")
  assert.deepEqual(repeat.facts.paths, ["src/tax.ts"])
  writePostEditMirrorState("claude-code", "s1", { ...repeat.nextState, lastPublishedRevision: 11 }, undefined, stateDir)

  const nextTurn = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s1",
    paths: ["src/invoice.ts", "src/tax.ts", "src/format.ts"],
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-2",
    deliveredRevision: 11,
    stateDir,
  })
  assert.equal(nextTurn.action, "publish")
  assert.equal(nextTurn.facts.prefix, "Accountability check")
  assert.deepEqual(nextTurn.facts.paths, ["src/format.ts"])

  // 5. Same session ID under a different program is completely isolated.
  const otherProgram = evaluatePostEditMirrorGuidance({
    program: "opencode",
    session: "s1",
    paths: ["src/invoice.ts"],
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-other",
    stateDir,
  })
  assert.equal(otherProgram.action, "publish")
  assert.deepEqual(otherProgram.facts.paths, ["src/invoice.ts"])

  // 6. Files edited with no active request are never asked about then or later; chat-only edits ARE asked.
  const idle = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s-idle",
    paths: ["src/quiet.ts"],
    isChatOnly: false,
    activeRequests: [],
    stateDir,
  })
  assert.equal(idle.action, "none")
  writePostEditMirrorState("claude-code", "s-idle", idle.nextState, undefined, stateDir)

  const laterActive = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s-idle",
    paths: ["src/quiet.ts"],
    isChatOnly: false,
    activeRequests,
    stateDir,
  })
  assert.equal(laterActive.action, "none")

  const chatEdit = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s-idle",
    paths: ["src/quiet.ts", "src/chat-edit.ts"],
    isChatOnly: true,
    activeRequests: [],
    stateDir,
  })
  assert.equal(chatEdit.action, "publish")
  assert.deepEqual(chatEdit.facts.paths, ["src/chat-edit.ts"])

  // 7. 120 modified files stay bounded within 4096 B facts budget and preserve overflow for next batch.
  const manyPaths = Array.from({ length: 120 }, (_, i) => `08_devOps_projects/rattorney/src/module-${i}.ts`)
  const batch1 = evaluatePostEditMirrorGuidance({
    program: "claude-code",
    session: "s-many",
    paths: manyPaths,
    isChatOnly: false,
    activeRequests,
    turnKey: "msg-many",
    stateDir,
  })
  assert.equal(batch1.action, "publish")
  assert.ok(Buffer.byteLength(JSON.stringify(batch1.facts), "utf8") <= 4096)
  assert.ok(batch1.facts.paths.length > 0 && batch1.nextState.pendingPaths.length > 0)

  // 8. Feature toggle independence: requests=false suppresses post-edit-mirror completely.
  const suppressed = buildContractContributionRequests({
    program: "claude-code",
    session: "s-off",
    snapshot: { phase: "working", isChatOnly: false, requests: [], activeRequests, paths: ["src/a.ts"], settled: [] },
    features: { requests: false },
    mirrorStateDir: stateDir,
  })
  assert.deepEqual(suppressed, [])
})

test("live rizzstructions replay: post-edit-mirror fires once per repo file, queues across observeOnly, survives restart, and isolates sessions", async (t) => {
  if (!existsSync(RIZZSTRUCTIONS_DIST_ENTRY)) {
    t.skip("rizzstructions dist build is unavailable")
    return
  }

  const { startRizzstructionsService } = (await import(pathToFileURL(RIZZSTRUCTIONS_DIST_ENTRY).href)) as {
    startRizzstructionsService: (opts: Record<string, unknown>) => Promise<{ url: string; close: () => Promise<void> }>
  }

  const root = mkdtempSync(join(tmpdir(), "rat-mirror-e2e-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const xdgConfig = join(root, "config")
  const xdgState = join(root, "state")
  const configDir = join(root, "playbook")
  const memoryDir = join(xdgState, "rizzstructions", "memory")
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, "targets.json"), JSON.stringify({ general: {}, targets: {} }), "utf8")

  const toolsFile = join(xdgConfig, "cmoniq-tools.json")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    CMONIQ_TOOLS_FILE: toolsFile,
    CMONIQ_WORK_FOCUS_STATE_DIR: join(xdgState, "work-focus"),
    RIZZSTRUCTIONS_CONTRIBUTION_CONTRACT: "1",
    RIZZSTRUCTIONS_SERVICE_URL: "",
  }

  // Install compiled bundled rattorney rizzplay and declare rattorney governed by rizzstructions.
  const bundledFile = bundledRattorneyRizzplayPath()!
  const bundledRizzdeck = resolve(dirname(bundledFile), "../rizzdeck")
  const bundledRizzplay = JSON.parse(readFileSync(bundledFile, "utf8")) as Rizzplay
  writeStoredRizzplay(rizzplayPath(env, "rattorney", "any"), {
    tool: "rattorney",
    surface: "any",
    inputHash: bundledRizzplay.inputHash,
    compiledAt: new Date().toISOString(),
    rizzplay: bundledRizzplay,
  })
  mkdirSync(xdgConfig, { recursive: true })
  writeFileSync(
    toolsFile,
    JSON.stringify({
      version: 1,
      tools: { rattorney: { enabled: true, governedBy: "rizzstructions", rizzdeck: bundledRizzdeck } },
    }),
    "utf8",
  )

  const refs = loadBundledContractContributionRefs()
  assert.ok(refs.postEditMirror, "bundled rizzplay must carry rattorney/post-edit-mirror")

  const postEvent = async (
    url: string,
    session: string,
    moments: string[],
    eventId: string,
    opts?: { observeOnly?: boolean; overrides?: Record<string, unknown> },
  ) => {
    const res = await fetch(`${url}/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        program: "claude-code",
        session,
        moments,
        ...(opts?.observeOnly ? { observeOnly: true } : { commitMode: "handoff", eventId, eventKind: moments[0] === "post-tool" ? "tool.after" : "prompt" }),
        overrides: opts?.overrides ?? {},
      }),
    })
    const json = (await res.json()) as { handoff?: { epoch: number; sayText: string; placedPrompts: { id: string; text: string }[]; placedWithdrawals: unknown[] } }
    if (!opts?.observeOnly && json.handoff) {
      await fetch(`${url}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ program: "claude-code", session, eventId, epoch: json.handoff.epoch, sayStatus: "emitted" }),
      })
    }
    return json.handoff
  }

  const service1 = await startRizzstructionsService({ configDir, memoryDir, port: 0, announce: false, env })
  try {
    env.RIZZSTRUCTIONS_SERVICE_URL = service1.url
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const publisher = createContractPublisher({ engine, store, program: "claude-code", env, contributionContract: 1 })

    // Session A: record reading with an active request, then edit src/dns.ts.
    await engine.recordPrompt({ session: "ses-a", prompt: "Fix DNS timeouts" })
    await engine.recordReading({
      session: "ses-a",
      facts: "DNS resolver stalls on reconnect.",
      "self-disclosure": "Values reliable reconnect recovery.",
      requests: [{ "requested-action": "Fix DNS timeouts", "expected-result": "reconnect succeeds cleanly" }],
    })
    await publisher.publish("ses-a")
    await postEvent(service1.url, "ses-a", ["prompt"], "a-p1", { overrides: { prompt: "Fix DNS timeouts" } })

    // Edit src/dns.ts -> post-edit-mirror fires once on tool.after.
    await engine.recordWrittenPaths("ses-a", ["src/dns.ts"])
    await publisher.publish("ses-a")
    const after1 = await postEvent(service1.url, "ses-a", ["post-tool"], "a-t1", {
      overrides: { tool: "edit", path: "src/dns.ts" },
    })
    assert.ok(after1?.placedPrompts.some((p) => p.id === "post-edit-mirror"), "post-edit-mirror must fire on first edit")
    assert.match(after1?.sayText ?? "", /Accountability check — newly modified file\(s\): src\/dns\.ts\./)

    // Subsequent read tool.after without new edits -> completely silent, zero withdrawal notice.
    const afterRead = await postEvent(service1.url, "ses-a", ["post-tool"], "a-t2", {
      overrides: { tool: "read", path: "src/dns.ts" },
    })
    assert.equal(afterRead?.placedPrompts.some((p) => p.id === "post-edit-mirror"), false)
    assert.deepEqual(afterRead?.placedWithdrawals, [])

    // Second new file in SAME turn -> compact wording.
    await engine.recordWrittenPaths("ses-a", ["src/retry.ts"])
    await publisher.publish("ses-a")
    const after2 = await postEvent(service1.url, "ses-a", ["post-tool"], "a-t3", {
      overrides: { tool: "edit", path: "src/retry.ts" },
    })
    assert.match(after2?.sayText ?? "", /Post-edit check — newly modified file\(s\): src\/retry\.ts\. Needed by an active request\?/)

    // Session B: observeOnly tool.after queues mirror until next speakable prompt; Session A's files never leak into B.
    await engine.recordPrompt({ session: "ses-b", prompt: "Update README" })
    await engine.recordReading({
      session: "ses-b",
      facts: "README missing new flag.",
      "self-disclosure": "Values accurate CLI documentation.",
      requests: [{ "requested-action": "Document flag in README", "expected-result": "flag listed clearly" }],
    })
    await publisher.publish("ses-b")
    await postEvent(service1.url, "ses-b", ["prompt"], "b-p1", { overrides: { prompt: "Update README" } })

    await engine.recordWrittenPaths("ses-b", ["README.md"])
    await publisher.publish("ses-b")
    await postEvent(service1.url, "ses-b", ["post-tool"], "b-t1-obs", {
      observeOnly: true,
      overrides: { tool: "edit", path: "README.md" },
    })

    const bFlush = await postEvent(service1.url, "ses-b", ["prompt"], "b-p2", { overrides: { prompt: "Continue." } })
    assert.match(bFlush?.sayText ?? "", /Accountability check — newly modified file\(s\): README\.md\./)
    assert.doesNotMatch(bFlush?.sayText ?? "", /src\/dns\.ts|src\/retry\.ts/, "session A files must never leak to session B")

    // Service restart: already-mirrored src/dns.ts and src/retry.ts do NOT fire again; new turn edit restores full wording.
    await service1.close()
    const service2 = await startRizzstructionsService({ configDir, memoryDir, port: 0, announce: false, env })
    try {
      env.RIZZSTRUCTIONS_SERVICE_URL = service2.url
      await publisher.publish("ses-a")
      const afterRestartPrompt = await postEvent(service2.url, "ses-a", ["prompt"], "a-p2", { overrides: { prompt: "Still working" } })
      assert.equal(afterRestartPrompt?.placedPrompts.some((p) => p.id === "post-edit-mirror"), false)

      await waitMs(5)
      await engine.recordPrompt({ session: "ses-a", prompt: "Also patch metrics" })
      await engine.recordReading({
        session: "ses-a",
        facts: "Metrics need reconnect counter.",
        "self-disclosure": "Values observable reconnect counters.",
        requests: [{ "requested-action": "Add reconnect counter", "expected-result": "counter increments on retry" }],
      })
      await engine.recordWrittenPaths("ses-a", ["src/metrics.ts"])
      await publisher.publish("ses-a")
      const nextTurnMirror = await postEvent(service2.url, "ses-a", ["post-tool"], "a-t4", {
        overrides: { tool: "edit", path: "src/metrics.ts" },
      })
      assert.match(nextTurnMirror?.sayText ?? "", /Accountability check — newly modified file\(s\): src\/metrics\.ts\./)
    } finally {
      await service2.close()
    }
  } finally {
    await service1.close().catch(() => {})
  }
})

test("adherence evaluation: recording calls satisfy historical and new request-reading checks with zero rattorney branches in generic evaluator", async (t) => {
  if (!existsSync(RIZZSTRUCTIONS_DIST_ENTRY)) {
    t.skip("rizzstructions dist build is unavailable")
    return
  }

  // Structural check: generic rizzstructions/src/adherence/ contains ZERO rattorney-specific branches.
  for (const file of readdirSync(RIZZSTRUCTIONS_ADHERENCE_SRC).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(join(RIZZSTRUCTIONS_ADHERENCE_SRC, file), "utf8")
    assert.equal(
      /\brattorney\b/i.test(source),
      false,
      `rizzstructions/src/adherence/${file} must not contain any rattorney-specific branch`,
    )
  }

  const { evaluateAdherence } = (await import(pathToFileURL(RIZZSTRUCTIONS_DIST_ENTRY).href)) as {
    evaluateAdherence: (opts: {
      historyDir: string
      configDir: string
      env: NodeJS.ProcessEnv
    }) => Promise<{ rizzes: readonly { id: string; source: string; measurable: boolean; deliveries: number; followed: number; notFollowed: number }[] }>
  }

  const root = mkdtempSync(join(tmpdir(), "rat-adherence-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const xdgConfig = join(root, "config")
  const configDir = join(root, "playbook")
  const historyDir = join(root, "history")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(historyDir, { recursive: true })
  writeFileSync(join(configDir, "targets.json"), JSON.stringify({ general: {}, targets: {} }), "utf8")

  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: xdgConfig }
  const bundledFile = bundledRattorneyRizzplayPath()!
  const bundledRizzplay = JSON.parse(readFileSync(bundledFile, "utf8")) as Rizzplay
  writeStoredRizzplay(rizzplayPath(env, "rattorney", "any"), {
    tool: "rattorney",
    surface: "any",
    inputHash: bundledRizzplay.inputHash,
    compiledAt: new Date().toISOString(),
    rizzplay: bundledRizzplay,
  })

  const line = (entry: Record<string, unknown>) =>
    JSON.stringify({ schemaVersion: 1, program: "claude-code", session: "s-adh", event: "prompt", step: entry.seq, deliveries: [], transitions: [], ...entry })

  writeFileSync(
    join(historyDir, "claude-code__s-adh.jsonl"),
    [
      // Historical wireId delivery followed by Claude/Antigravity MCP read_request.
      line({ seq: 1, at: 1000, emittedAt: 1000, evidence: "confirmed", deliveries: [{ id: "request-reading", form: "full", reason: "activation", tokens: 20, emittedAt: 1000 }] }),
      line({ seq: 2, at: 1100, event: "tool.after", evidence: "confirmed", work: { tool: "mcp__rattorney__read_request" } }),
      // Canonical contribution ref delivery followed by OpenCode MCP rattorney_read_request.
      line({ seq: 3, at: 2000, emittedAt: 2000, evidence: "confirmed", deliveries: [{ id: "rattorney/request-reading", form: "full", reason: "activation", tokens: 20, emittedAt: 2000 }] }),
      line({ seq: 4, at: 2100, event: "tool.after", evidence: "confirmed", work: { tool: "rattorney_read_request" } }),
      // Historical wireId delivery followed by CLI recording call.
      line({ seq: 5, at: 3000, emittedAt: 3000, evidence: "confirmed", deliveries: [{ id: "request-reading", form: "nudge", reason: "activation", tokens: 8, emittedAt: 3000 }] }),
      line({ seq: 6, at: 3100, event: "tool.after", evidence: "confirmed", work: { tool: "Bash", command: "rattorney request reading --session s-adh --stdin" } }),
      // Quoted echo prose must NOT satisfy the check.
      line({ seq: 7, at: 4000, emittedAt: 4000, evidence: "confirmed", deliveries: [{ id: "rattorney/request-reading", form: "nudge", reason: "activation", tokens: 8, emittedAt: 4000 }] }),
      line({ seq: 8, at: 4100, event: "tool.after", evidence: "confirmed", work: { tool: "Bash", command: 'echo "rattorney request reading"' } }),
      // post-edit-mirror contribution delivery appears with source "rizzplay".
      line({ seq: 9, at: 5000, emittedAt: 5000, evidence: "confirmed", deliveries: [{ id: "post-edit-mirror", form: "full", reason: "activation", tokens: 12, emittedAt: 5000 }] }),
    ].join("\n") + "\n",
    "utf8",
  )

  const report = await evaluateAdherence({ historyDir, configDir, env })
  const reading = report.rizzes.find((r) => r.id === "request-reading")
  assert.ok(reading)
  assert.equal(reading.source, "rizzplay")
  assert.equal(reading.measurable, true)
  assert.equal(reading.deliveries, 4)
  assert.equal(reading.followed, 3)
  assert.equal(reading.notFollowed, 1)

  const mirror = report.rizzes.find((r) => r.id === "post-edit-mirror")
  assert.ok(mirror)
  assert.equal(mirror.source, "rizzplay")
  assert.equal(mirror.deliveries, 1)
  assert.ok(POST_EDIT_MIRROR_CONTRIBUTION_REF === "rattorney/post-edit-mirror")
})

test("guards preserved: normal write refusal and standalone focus protection retain previous behaviour", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rat-guards-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...process.env, CMONIQ_WORK_FOCUS_STATE_DIR: join(root, "focus") }
  writeAbilityCatalog(["target:rattorney", "domain:testing-and-reliability"], env, {
    "dev-check": ["target:rattorney", "domain:testing-and-reliability"],
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const warnings = createSessionWarningStore()

  // 1. Normal write refusal: unread prompt refuses write before read_request.
  await engine.recordPrompt({ session: "ses-guard", prompt: "Edit src/app.ts" })
  const refused = await evaluateWriteGates({
    engine,
    ide: "claude-code",
    sessionId: "ses-guard",
    tool: "edit",
    bareTool: "edit",
    input: { filePath: join(root, "src/app.ts") },
    checkout: { dir: root, repoRoot: root },
    features: DEFAULT_FEATURES,
    focusEnv: env,
    warnings,
    warnedOverlaps: new Set(),
    resolveFacts: () => undefined,
    guardModeOf: () => "off",
    checkoutGuardModeOf: () => "off",
    parallelWorkNotices: async () => [],
  })
  assert.equal(refused.length, 1)
  assert.equal(refused[0]?.kind, "refuse")
  assert.match((refused[0] as { reason: string }).reason, /read_request|reading/i)

  // 2. Standalone focus protection: reading without focus triggers one-time write advisory,
  //    and mandatory task-focus lock refuses dropping required abilities.
  await engine.recordReading({
    session: "ses-guard",
    facts: "src/app.ts needs a fix.",
    "self-disclosure": "Values safe verified edits.",
    requests: [{ "requested-action": "Update src/app.ts", "expected-result": "app compiles cleanly" }],
  })
  const advisory = await evaluateSessionFocusWriteGate({
    engine,
    sessionId: "ses-guard",
    features: DEFAULT_FEATURES,
    env,
    warnings,
  })
  assert.equal(advisory.allowed, true)
  assert.ok(advisory.advisory, "missing optional focus emits standalone focus advisory")

  writeTaskFocusLock(
    "ses-guard",
    {
      taskId: "t-lock-test",
      stepIndex: 1,
      stepLabel: "Verify",
      requiredAbilities: ["domain:testing-and-reliability"],
    },
    env,
  )
  const dropped = validateReadingFocus("ses-guard", { abilities: ["target:rattorney"] }, env)
  assert.equal(dropped.ok, false, "mandatory task-focus lock refuses dropping required ability")
})
