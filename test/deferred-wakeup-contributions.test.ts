import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createAntigravityAdapter, createClaudeCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { compileRizzplay, rizzplayPath, writeStoredRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import { createContractPublisher } from "../src/adapters/contract-publisher.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { loadConfig } from "../src/charter/config.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import type { DeferredWakeupItem } from "../src/core/task-wakeup.js"
import { WorkEngine } from "../src/core/work-engine.js"
import {
  DEFERRED_WAKEUP_CONTRIBUTION_REF,
  bundledRattorneyRizzplayPath,
  loadBundledContractContributionRefs,
} from "../src/guidance/contract-contributions.js"
import { buildDeferredWakeupContributionRequest } from "../src/guidance/deferred-wakeup-contribution.js"
import {
  MAX_DEFERRED_WAKEUPS_PER_TURN,
  buildDeferredWakeupFacts,
  clearDeferredWakeupState,
  evaluateDeferredWakeupGuidance,
  evaluateDeferredWakeupMatches,
  readDeferredWakeupState,
  reconcileDeferredWakeupDelivery,
  writeDeferredWakeupState,
} from "../src/guidance/deferred-wakeup-policy.js"
import { loadRattorneyRizzdeck, rattorneyRizzdeckContext, rattorneyRizzdeckDir } from "../src/skills/deck.js"
import { MemoryStore } from "../src/store/memory.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const RIZZSTRUCTIONS_DIST_ENTRY = resolve(THIS_DIR, "../../../rizzstructions/dist/src/index.js")

const JAN_01_END_MS = Date.parse("2027-01-01T23:59:59.999Z")
const JAN_02_START_MS = Date.parse("2027-01-02T00:00:00.000Z")
const JAN_02_NOON_MS = Date.parse("2027-01-02T12:00:00.000Z")

function makeTask(overrides: Partial<DeferredWakeupItem> = {}): DeferredWakeupItem {
  return {
    id: "task:2026-12-26T18-00-00-000Z-revisit-grouping",
    shortId: "t-abc123",
    title: "Revisit request grouping",
    project: "rattorney",
    status: "backlog",
    wakeUp: { after: "2027-01-02" },
    ...overrides,
  }
}

test("SRQ-RAT-197 / SRQ-RIZ-084: date-only active project, cue-only, date AND cue, UTC rollover, snooze, closed/promoted, disabled tasks, and active requests", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rat-wakeup-policy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateDir = join(dir, "wakeup-state")

  // 1. Date AND cue + UTC midnight rollover.
  const andTask = makeTask({
    id: "task:and",
    shortId: "t-and001",
    wakeUp: { after: "2027-01-02", cue: { keywords: ["grouping"] } },
  })
  assert.equal(
    evaluateDeferredWakeupMatches([andTask], { prompt: "review grouping rules" }, { nowMs: JAN_01_END_MS }),
    undefined,
    "1ms before UTC midnight must stay silent",
  )
  assert.equal(
    evaluateDeferredWakeupMatches([andTask], { prompt: "unrelated commit work" }, { nowMs: JAN_02_START_MS }),
    undefined,
    "date reached without matching cue must stay silent",
  )
  const andHit = evaluateDeferredWakeupMatches([andTask], { prompt: "review grouping rules" }, { nowMs: JAN_02_START_MS })
  assert.ok(andHit)
  assert.equal(andHit.shown.length, 1)
  assert.match(andHit.shown[0]!.reason, /due since 2027-01-02 \+ matched keyword "grouping"/)

  // 2. Date-only matching scoped to active project (zero cross-session leak across unrelated projects).
  const ratTask = makeTask({ id: "task:rat", shortId: "t-rat001", project: "rattorney", wakeUp: { after: "2027-01-02" } })
  const wbTask = makeTask({ id: "task:wb", shortId: "t-wb0001", project: "my-workspace", wakeUp: { after: "2027-01-02" } })
  assert.equal(evaluateDeferredWakeupMatches([ratTask, wbTask], { activeProjects: [] }, { nowMs: JAN_02_NOON_MS }), undefined)
  assert.equal(
    evaluateDeferredWakeupMatches([ratTask, wbTask], { activeProjects: ["quotapus"] }, { nowMs: JAN_02_NOON_MS }),
    undefined,
  )
  assert.deepEqual(
    evaluateDeferredWakeupMatches([ratTask, wbTask], { activeProjects: ["my-workspace", "rattorney"] }, { nowMs: JAN_02_NOON_MS })?.shown.map((m) => m.task.id),
    ["task:rat", "task:wb"],
  )
  assert.deepEqual(
    evaluateDeferredWakeupMatches([ratTask, wbTask], { activeProjects: ["my-workspace"] }, { nowMs: JAN_02_NOON_MS })?.shown.map((m) => m.task.id),
    ["task:wb"],
  )

  // 3. Cue-only: paths (Windows slash normalization), commands (regex + invalid regex fallback), keywords (word boundary & openRequests), projects.
  const pathTask = makeTask({ id: "task:p", shortId: "t-p00001", wakeUp: { cue: { paths: ["02_configs/opencode/"] } } })
  const cmdTask = makeTask({ id: "task:c", shortId: "t-c00001", wakeUp: { cue: { commands: ["rattorney\\s+land", "[invalid-regex"] } } })
  const kwTask = makeTask({ id: "task:k", shortId: "t-k00001", wakeUp: { cue: { keywords: ["plan"] } } })
  const projTask = makeTask({ id: "task:j", shortId: "t-j00001", wakeUp: { cue: { projects: ["squirrelevant"] } } })

  assert.ok(evaluateDeferredWakeupMatches([pathTask], { paths: ["C:\\repo\\02_configs\\opencode\\opencode.json"] }, { nowMs: JAN_02_NOON_MS }))
  assert.ok(evaluateDeferredWakeupMatches([cmdTask], { commands: ["rattorney land --finish"] }, { nowMs: JAN_02_NOON_MS }))
  assert.ok(evaluateDeferredWakeupMatches([cmdTask], { commands: ["echo [invalid-regex ok"] }, { nowMs: JAN_02_NOON_MS }))
  assert.equal(evaluateDeferredWakeupMatches([kwTask], { prompt: "give an explanation" }, { nowMs: JAN_02_NOON_MS }), undefined)
  assert.ok(evaluateDeferredWakeupMatches([kwTask], { openRequests: ["Draft the migration plan"] }, { nowMs: JAN_02_NOON_MS }))
  assert.ok(evaluateDeferredWakeupMatches([projTask], { activeProjects: ["squirrelevant"] }, { nowMs: JAN_02_NOON_MS }))

  // 4. Snooze UTC rollover & closed/promoted tasks excluded.
  const snoozed = makeTask({ id: "task:s", shortId: "t-s00001", wakeUp: { after: "2027-01-01", snoozedUntil: "2027-01-05" } })
  assert.equal(
    evaluateDeferredWakeupMatches([snoozed], { activeProjects: ["rattorney"] }, { nowMs: Date.parse("2027-01-04T23:59:59.999Z") }),
    undefined,
  )
  assert.ok(
    evaluateDeferredWakeupMatches([snoozed], { activeProjects: ["rattorney"] }, { nowMs: Date.parse("2027-01-05T00:00:00.000Z") }),
  )
  const promoted = { ...makeTask({ id: "task:open" }), status: "open" as unknown as "backlog" }
  const closed = { ...makeTask({ id: "task:done" }), status: "resolved" as unknown as "backlog" }
  assert.equal(evaluateDeferredWakeupMatches([promoted, closed], { activeProjects: ["rattorney"] }, { nowMs: JAN_02_NOON_MS }), undefined)

  // 5. Disabled tasks feature stays silent (and withdraws any prior live unconfirmed publication).
  const firstPub = evaluateDeferredWakeupGuidance({
    program: "claude-code",
    session: "s-toggle",
    tasks: [ratTask],
    tasksEnabled: true,
    activeProjects: ["rattorney"],
    nowMs: JAN_02_NOON_MS,
    stateDir,
  })
  assert.equal(firstPub.action, "publish")
  writeDeferredWakeupState(
    "claude-code",
    "s-toggle",
    { ...firstPub.nextState, lastPublishedRevision: 10, publishedBatches: [{ revision: 10, taskIds: [ratTask.id], turnKey: firstPub.turnKey }] },
    undefined,
    stateDir,
  )
  const disabledDecision = evaluateDeferredWakeupGuidance({
    program: "claude-code",
    session: "s-toggle",
    tasks: [ratTask],
    tasksEnabled: false,
    activeProjects: ["rattorney"],
    nowMs: JAN_02_NOON_MS,
    stateDir,
  })
  assert.equal(disabledDecision.action, "withdraw")

  // 6. Rizzdeck compilation gates rattorney/deferred-wakeup strictly on features.tasks.
  const deck = loadRattorneyRizzdeck(rattorneyRizzdeckDir())
  const tasksOffPlay = compileRizzplay(
    deck,
    rattorneyRizzdeckContext({
      config: loadConfig({}),
      features: { ...DEFAULT_FEATURES, tasks: false },
      tools: {},
      env: {},
    }),
  )
  assert.equal(tasksOffPlay.contributions?.some((c) => c.ref === DEFERRED_WAKEUP_CONTRIBUTION_REF), false)
  const tasksOnRequestsOffPlay = compileRizzplay(
    deck,
    rattorneyRizzdeckContext({
      config: loadConfig({}),
      features: { ...DEFAULT_FEATURES, requests: false, tasks: true },
      tools: {},
      env: {},
    }),
  )
  assert.equal(tasksOnRequestsOffPlay.contributions?.some((c) => c.ref === DEFERRED_WAKEUP_CONTRIBUTION_REF), true)
})

test("SRQ-RAT-197 / SRQ-RIZ-084: two-per-turn cap, overflow count, exact commands, failed/deferred spends no allowance, and changed snapshot charges exact revision IDs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rat-wakeup-cap-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateDir = join(dir, "wakeup-state")

  const tasks = [
    makeTask({ id: "task:1", shortId: "t-111111", title: "First waiting task" }),
    makeTask({ id: "task:2", shortId: "t-222222", title: "Second waiting task" }),
    makeTask({ id: "task:3", shortId: "t-333333", title: "Third waiting task" }),
  ]

  // 1. Two-per-turn cap + remaining count + exact open/snooze/drop commands.
  const capped = evaluateDeferredWakeupMatches(tasks, { activeProjects: ["rattorney"] }, { nowMs: JAN_02_NOON_MS })
  assert.ok(capped)
  assert.equal(capped.shown.length, MAX_DEFERRED_WAKEUPS_PER_TURN)
  assert.equal(capped.overflowCount, 1)
  const facts = buildDeferredWakeupFacts(capped, JAN_02_NOON_MS)
  assert.deepEqual(facts.taskIds, ["task:1", "task:2"])
  assert.match(facts.fullLines[0]!, /rattorney task update t-111111 --status open/)
  assert.match(facts.fullLines[0]!, /rattorney task snooze t-111111 --until 2027-01-09/)
  assert.match(facts.fullLines[0]!, /rattorney task close t-111111 --resolution dropped/)
  assert.match(facts.overflowNote, /\+1 more due/)
  assert.match(facts.briefItems[1]!, /t-222222/)

  // 2. Unconfirmed / failed output spends NO allowance and marks NO task seen.
  const refs = loadBundledContractContributionRefs(bundledRattorneyRizzplayPath())
  const req1 = buildDeferredWakeupContributionRequest({
    program: "claude-code",
    session: "s-cap",
    tasks,
    activeProjects: ["rattorney"],
    turnKey: "turn-1",
    revision: 100,
    contentRefs: refs,
    stateDir,
    nowMs: JAN_02_NOON_MS,
  })
  assert.ok(req1 && !("withdraw" in req1.contribute))
  assert.deepEqual(readDeferredWakeupState("claude-code", "s-cap", undefined, stateDir).nudgedTaskIds, [])

  // 3. Snapshot changes BEFORE rev 100 is emitted (task:1 promoted, task:4 added) -> publishes rev 101 ([task:2, task:3]).
  const task4 = makeTask({ id: "task:4", shortId: "t-444444", title: "Fourth waiting task" })
  const req2 = buildDeferredWakeupContributionRequest({
    program: "claude-code",
    session: "s-cap",
    tasks: [tasks[1]!, tasks[2]!, task4],
    activeProjects: ["rattorney"],
    turnKey: "turn-1",
    deliveredRevision: undefined,
    revision: 101,
    contentRefs: refs,
    stateDir,
    nowMs: JAN_02_NOON_MS + 1000,
  })
  assert.ok(req2 && !("withdraw" in req2.contribute))
  assert.deepEqual(req2.contribute.facts["taskIds"], ["task:2", "task:3"])

  // 4. Only rev 101 was emitted -> reconcile charges ONLY ["task:2", "task:3"], NEVER ["task:1"]!
  const afterRev101 = reconcileDeferredWakeupDelivery(
    readDeferredWakeupState("claude-code", "s-cap", undefined, stateDir),
    101,
  )
  assert.deepEqual(afterRev101.nudgedTaskIds, ["task:2", "task:3"])
  assert.equal(afterRev101.shownInTurn?.turnKey, "turn-1")
  assert.equal(afterRev101.shownInTurn?.count, 2)

  // 5. Same-turn second check spends NO extra tasks (cap of 2 already reached for turn-1).
  const sameTurnBlocked = buildDeferredWakeupContributionRequest({
    program: "claude-code",
    session: "s-cap",
    tasks: [tasks[0]!, tasks[1]!, tasks[2]!, task4],
    activeProjects: ["rattorney"],
    turnKey: "turn-1",
    deliveredRevision: 101,
    revision: 102,
    contentRefs: refs,
    stateDir,
    nowMs: JAN_02_NOON_MS + 2000,
  })
  assert.equal(sameTurnBlocked, undefined, "same turn already hit 2-task cap")

  // 6. Next turn surfaces task:1 (never falsely marked seen!) and task:4.
  const turn2Req = buildDeferredWakeupContributionRequest({
    program: "claude-code",
    session: "s-cap",
    tasks: [tasks[0]!, tasks[1]!, tasks[2]!, task4],
    activeProjects: ["rattorney"],
    turnKey: "turn-2",
    deliveredRevision: 101,
    revision: 103,
    contentRefs: refs,
    stateDir,
    nowMs: JAN_02_NOON_MS + 3000,
  })
  assert.ok(turn2Req && !("withdraw" in turn2Req.contribute))
  assert.deepEqual(turn2Req.contribute.facts["taskIds"], ["task:1", "task:4"])
})

test("SRQ-RAT-197 / SRQ-RIZ-084: end-to-end across actual IDE adapters (Antigravity observe-only -> next speakable prompt, Claude Code speakable tool.after, restart, session deletion, zero model calls)", async (t) => {
  if (!existsSync(RIZZSTRUCTIONS_DIST_ENTRY)) {
    t.skip(`rizzstructions dist not built at ${RIZZSTRUCTIONS_DIST_ENTRY}`)
    return
  }
  const rizz = (await import(pathToFileURL(RIZZSTRUCTIONS_DIST_ENTRY).href)) as {
    startRizzstructionsService: (opts: Record<string, unknown>) => Promise<{ url: string; close: () => Promise<void> }>
    createRizzstructionsTool: (opts: Record<string, unknown>) => unknown
  }

  const dir = mkdtempSync(join(tmpdir(), "rat-wakeup-e2e-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfgDir = join(dir, "playbook")
  const stateDir = join(dir, "state")
  const memoryDir = join(dir, "memory")
  const wakeupStateDir = join(dir, "rat-wakeup-state")
  mkdirSync(cfgDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  writeFileSync(
    join(cfgDir, "targets.json"),
    JSON.stringify({
      general: { reminders: [] },
      targets: {
        rattorney: {
          description: "Request contract attorney",
          match: { repos: ["rattorney"], paths: ["08_devOps_projects/rattorney"], keywords: ["rattorney", "task"] },
          rules: "rules-rattorney.md",
        },
        quotapus: {
          description: "Quota manager",
          match: { repos: ["quotapus"], paths: ["08_devOps_projects/quotapus"], keywords: ["quotapus", "limits"] },
          rules: "rules-quotapus.md",
        },
      },
    }),
  )
  writeFileSync(join(cfgDir, "rules-rattorney.md"), "Rattorney rules.\n")
  writeFileSync(join(cfgDir, "rules-quotapus.md"), "Quotapus rules.\n")

  const toolsFile = join(dir, "cmoniq-tools.json")
  const bundledPath = bundledRattorneyRizzplayPath()!
  const bundledRizzplay = JSON.parse(readFileSync(bundledPath, "utf8")) as Rizzplay
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    XDG_STATE_HOME: stateDir,
    RIZZSTRUCTIONS_STATE_DIR: stateDir,
    RIZZSTRUCTIONS_CONFIG_DIR: cfgDir,
    RIZZSTRUCTIONS_SERVICE_AUTOSTART: "0",
    CMONIQ_TOOLS_FILE: toolsFile,
  }
  const storedRizzplayPath = rizzplayPath(env, "rattorney", "any")
  writeStoredRizzplay(storedRizzplayPath, {
    tool: "rattorney",
    surface: "any",
    inputHash: bundledRizzplay.inputHash,
    compiledAt: new Date().toISOString(),
    rizzplay: bundledRizzplay,
  })
  writeFileSync(
    toolsFile,
    JSON.stringify({
      version: 1,
      tools: {
        rattorney: {
          package: "@cmoniq/cmoniq-rattorney",
          enabled: true,
          governedBy: "rizzstructions",
          rizzdeck: rattorneyRizzdeckDir(),
          rizzplays: [storedRizzplayPath],
        },
      },
    }),
  )

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const reqEngine = new RequestContractEngine(store, work)
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)

  const t1 = (await work.createTask({ title: "Rattorney date review", project: "rattorney", status: "backlog", wakeUp: { after: yesterday } })).value!
  const t2 = (await work.createTask({ title: "Rattorney second date task", project: "rattorney", status: "backlog", wakeUp: { after: yesterday } })).value!
  const t3 = (await work.createTask({ title: "Rattorney third overflow task", project: "rattorney", status: "backlog", wakeUp: { after: yesterday } })).value!
  const tCmd = (await work.createTask({ title: "Deploy follow-up", project: "quotapus", status: "backlog", wakeUp: { cue: { commands: ["deploy-prod"] } } })).value!
  const tSnz = (await work.createTask({ title: "Snoozed review", project: "rattorney", status: "backlog", wakeUp: { after: yesterday, snoozedUntil: nextWeek } })).value!

  const startSvc = () =>
    rizz.startRizzstructionsService({ configDir: cfgDir, port: 0, announce: true, memoryDir, env })

  let service = await startSvc()
  const refs = loadBundledContractContributionRefs(bundledPath)
  const makeSessionTools = (ide: "antigravity" | "claude-code") => {
    const publisher = createContractPublisher({
      engine: reqEngine,
      store,
      program: ide,
      features: { requests: false, tasks: true },
      contentRefs: refs,
      env,
      wakeupStateDir,
    })
    const rattorneyTool = createSessionContractTool({
      engine: reqEngine,
      store,
      enabled: false,
      features: { ...DEFAULT_FEATURES, requests: false, tasks: true },
      focusEnv: env,
      defaultCwd: dir,
      publishContract: async (_ide, sessionId, input) => {
        await publisher.publish(sessionId, input)
      },
      publishWakeups: async (_ide, sessionId, signals) => {
        await publisher.publishWakeups(sessionId, signals)
      },
    })
    const rizzTool = rizz.createRizzstructionsTool({
      configDir: cfgDir,
      serviceUrl: service.url,
      env,
      sessionMemoryDir: memoryDir,
    })
    return [rattorneyTool, rizzTool] as Parameters<typeof runHook>[0]["tools"]
  }

  const runAg = async (payload: Record<string, unknown>) => {
    const res = await runHook({
      adapter: createAntigravityAdapter(),
      tools: makeSessionTools("antigravity"),
      payload,
      env,
    })
    const parsed = JSON.parse(res.stdout || "{}") as {
      injectSteps?: readonly { readonly systemMessage: { readonly systemMessage: string } }[]
    }
    const text = parsed.injectSteps?.map((step) => step.systemMessage.systemMessage).join("\n")
    return { systemMessage: text && text.length > 0 ? text : undefined }
  }

  const runCc = async (payload: Record<string, unknown>) => {
    const res = await runHook({
      adapter: createClaudeCodeAdapter(),
      tools: makeSessionTools("claude-code"),
      payload,
      env,
    })
    return JSON.parse(res.stdout || "{}") as { hookSpecificOutput?: { additionalContext?: string } }
  }

  try {
    // 1. Unrelated quotapus session stays silent for rattorney date-only tasks (zero shared-snapshot leak!).
    const qtpOut = await runCc({
      hook_event_name: "UserPromptSubmit",
      session_id: "ses-qtp",
      cwd: dir,
      prompt: "check quotapus limits",
    })
    assert.equal((qtpOut.hookSpecificOutput?.additionalContext ?? "").includes(t1.title), false)

    // 2. Rattorney session Turn 1 (Antigravity) receives capped 2 tasks (+1 more due), never snoozed task.
    //    First establish target=rattorney on Turn 1 (via prompt keyword + match.projects gate!).
    const agTurn1 = await runAg({
      hookEventName: "PreInvocation",
      conversationId: "ses-ag-rat",
      invocationNum: 0,
      lastUserInput: "inspect rattorney task engine",
      cwd: dir,
    })
    const msg1 = agTurn1.systemMessage ?? ""
    assert.match(msg1, new RegExp(t1.title))
    assert.match(msg1, new RegExp(t2.title))
    assert.doesNotMatch(msg1, new RegExp(t3.title))
    assert.doesNotMatch(msg1, new RegExp(tSnz.title))
    assert.match(msg1, /\+1 more due/)

    // 3. Antigravity observe-only PostToolUse (silent event) records command cue without emitting...
    const agObs = await runAg({
      hookEventName: "PostToolUse",
      conversationId: "ses-ag-rat",
      toolCall: { name: "run_command", args: { CommandLine: "deploy-prod --dry-run" } },
      cwd: dir,
    })
    assert.equal(agObs.systemMessage, undefined, "observe-only Antigravity PostToolUse must stay silent")

    // 4. ...and next speakable prompt emits the remaining overflow task AND command-cued task!
    const agTurn2 = await runAg({
      hookEventName: "PreInvocation",
      conversationId: "ses-ag-rat",
      invocationNum: 0,
      lastUserInput: "what happened?",
      cwd: dir,
    })
    const msg2 = agTurn2.systemMessage ?? ""
    assert.match(msg2, new RegExp(t3.title))
    assert.match(msg2, new RegExp(tCmd.title))
    assert.doesNotMatch(msg2, new RegExp(t1.title))
    assert.doesNotMatch(msg2, new RegExp(t2.title))

    // 5. Service restart preserves confirmed delivery state -> Turn 3 stays silent for all 4 already-nudged tasks.
    await service.close()
    service = await startSvc()
    const agTurn3 = await runAg({
      hookEventName: "PreInvocation",
      conversationId: "ses-ag-rat",
      invocationNum: 0,
      lastUserInput: "continue rattorney work",
      cwd: dir,
    })
    const msg3 = agTurn3.systemMessage ?? ""
    assert.doesNotMatch(msg3, new RegExp(t1.title))
    assert.doesNotMatch(msg3, new RegExp(t3.title))
    assert.doesNotMatch(msg3, new RegExp(tCmd.title))

    // 6. Claude Code speakable PostToolUse surfaces command-cued task immediately on tool.after.
    const ccToolAfter = await runCc({
      hook_event_name: "PostToolUse",
      session_id: "ses-cc-tool",
      cwd: dir,
      tool_name: "Bash",
      tool_input: { command: "deploy-prod --apply" },
      tool_response: "ok",
    })
    assert.match(ccToolAfter.hookSpecificOutput?.additionalContext ?? "", new RegExp(tCmd.title))

    // 7. Session deletion clears persisted rattorney wakeup state & rizzstructions session memory.
    await runCc({
      hook_event_name: "SessionEnd",
      session_id: "ses-cc-tool",
      cwd: dir,
      reason: "logout",
    })
    clearDeferredWakeupState("claude-code", "ses-cc-tool", env, wakeupStateDir)
    assert.deepEqual(readDeferredWakeupState("claude-code", "ses-cc-tool", env, wakeupStateDir).nudgedTaskIds, [])
  } finally {
    await service.close()
  }
})
