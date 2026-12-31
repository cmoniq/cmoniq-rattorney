import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { rizzplayPath, writeStoredRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import { createContractPublisher, standaloneContractCueText } from "../src/adapters/contract-publisher.js"
import { evaluateWriteGates } from "../src/adapters/evaluate-write-gates.js"
import { createSessionWarningStore } from "../src/adapters/session-warning-store.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import {
  OFFLINE_MODE_CONTRIBUTION_REF,
  bundledRattorneyRizzplayPath,
  loadBundledContractContributionRefs,
} from "../src/guidance/contract-contributions.js"
import {
  BOARD_HEALTH_CHECK_COMMAND,
  DEFAULT_MIN_OUTAGE_MS,
  clearOfflineModeState,
  evaluateOfflineModeGuidance,
  writeOfflineModeState,
} from "../src/guidance/offline-mode-policy.js"
import { MemoryStore } from "../src/store/memory.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const RIZZSTRUCTIONS_DIST_ENTRY = resolve(THIS_DIR, "../../../rizzstructions/dist/src/index.js")

class DegradableMemoryStore extends MemoryStore {
  degraded = false
  offlineSince: string | undefined = undefined
}

test("offline-mode-policy.ts: transient blip, sustained outage, queued-overtaken recovery, confirmed recovery, and program isolation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rat-offline-policy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateDir = join(dir, "offline-state")

  let now = Date.parse("2026-12-30T12:00:00.000Z")
  const blipStart = new Date(now).toISOString()

  // 1. Online stays silent.
  assert.equal(
    evaluateOfflineModeGuidance({ program: "claude-code", session: "s1", offline: false, nowMs: now, stateDir }).action,
    "none",
  )

  // 2. Transient outage (< 30 s) stays silent and clears quietly on recovery.
  now += 5_000
  const blip = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s1",
    offline: true,
    offlineSince: blipStart,
    nowMs: now,
    stateDir,
  })
  assert.equal(blip.action, "none")
  assert.equal(blip.nextState.phase, "pending")
  writeOfflineModeState("claude-code", "s1", blip.nextState, undefined, stateDir)

  now += 10_000
  const blipRecovered = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s1",
    offline: false,
    nowMs: now,
    stateDir,
  })
  assert.equal(blipRecovered.action, "none")
  assert.equal(blipRecovered.nextState.phase, "online")
  writeOfflineModeState("claude-code", "s1", blipRecovered.nextState, undefined, stateDir)

  // 3. Fallback without offlineSince tracks first-seen clock time.
  const firstSeenIso = new Date(now).toISOString()
  const noSince1 = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-nosince",
    offline: true,
    nowMs: now,
    stateDir,
  })
  assert.equal(noSince1.action, "none")
  writeOfflineModeState("claude-code", "s-nosince", noSince1.nextState, undefined, stateDir)

  now += DEFAULT_MIN_OUTAGE_MS
  const noSince2 = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-nosince",
    offline: true,
    nowMs: now,
    stateDir,
  })
  assert.equal(noSince2.action, "publish")
  assert.ok(noSince2.facts.headline.includes(firstSeenIso))

  // 4. Queued (undelivered) sustained outage overtaken by recovery -> withdraws with ZERO recovery notice.
  const queuedStart = new Date(now - DEFAULT_MIN_OUTAGE_MS - 1_000).toISOString()
  const sustained = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-queued",
    offline: true,
    offlineSince: queuedStart,
    nowMs: now,
    stateDir,
  })
  assert.equal(sustained.action, "publish")
  writeOfflineModeState("claude-code", "s-queued", { ...sustained.nextState, lastPublishedRevision: 50 }, undefined, stateDir)

  const overtaken = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-queued",
    offline: false,
    deliveredRevision: undefined,
    nowMs: now + 5_000,
    stateDir,
  })
  assert.equal(overtaken.action, "withdraw", "undelivered outage overtaken by recovery must withdraw silently without recovery notice")
  assert.equal(overtaken.nextState.phase, "online")

  // 5. Confirmed delivered outage followed by recovery -> one-shot recovery notice, then silent withdrawal.
  const confirmedOutage = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-real",
    offline: true,
    offlineSince: queuedStart,
    nowMs: now,
    stateDir,
  })
  assert.equal(confirmedOutage.action, "publish")
  writeOfflineModeState("claude-code", "s-real", { ...confirmedOutage.nextState, lastPublishedRevision: 60 }, undefined, stateDir)

  // Still offline with same sinceIso -> no redundant publish (per-turn cadence shortens to nudge).
  const stillOffline = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-real",
    offline: true,
    offlineSince: queuedStart,
    deliveredRevision: 60,
    nowMs: now + 10_000,
    stateDir,
  })
  assert.equal(stillOffline.action, "none")

  // Board recovers after rev 60 was delivered -> publish one-shot recovery notice.
  const recovery = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-real",
    offline: false,
    deliveredRevision: 60,
    nowMs: now + 15_000,
    stateDir,
  })
  assert.equal(recovery.action, "publish")
  assert.match(recovery.facts.headline, /The remote server answers again/)
  assert.ok(recovery.facts.headline.includes(queuedStart))
  assert.ok(recovery.facts.details.join("\n").includes(BOARD_HEALTH_CHECK_COMMAND))
  writeOfflineModeState("claude-code", "s-real", { ...recovery.nextState, lastPublishedRevision: 61 }, undefined, stateDir)

  // Once rev 61 is delivered -> withdraw silently so subsequent online prompts pay zero tokens.
  const done = evaluateOfflineModeGuidance({
    program: "claude-code",
    session: "s-real",
    offline: false,
    deliveredRevision: 61,
    nowMs: now + 20_000,
    stateDir,
  })
  assert.equal(done.action, "withdraw")
  assert.equal(done.nextState.phase, "online")

  // 6. Same session ID on a different program stays completely isolated.
  const otherProgram = evaluateOfflineModeGuidance({
    program: "opencode",
    session: "s-real",
    offline: false,
    nowMs: now + 20_000,
    stateDir,
  })
  assert.equal(otherProgram.action, "none")
  clearOfflineModeState("claude-code", "s-real", undefined, stateDir)
})

test("live rizzstructions replay: transient, sustained, recovery, queued-overtaken recovery, and independent feature toggles", async (t) => {
  if (!existsSync(RIZZSTRUCTIONS_DIST_ENTRY)) {
    t.skip("rizzstructions dist build is unavailable")
    return
  }

  const { startRizzstructionsService } = (await import(pathToFileURL(RIZZSTRUCTIONS_DIST_ENTRY).href)) as {
    startRizzstructionsService: (opts: Record<string, unknown>) => Promise<{ url: string; close: () => Promise<void> }>
  }

  const root = mkdtempSync(join(tmpdir(), "rat-offline-e2e-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const xdgConfig = join(root, "config")
  const xdgState = join(root, "state")
  const configDir = join(root, "playbook")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(xdgConfig, { recursive: true })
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
  // Configure rattorney with requests & tasks disabled and offline_cache enabled so both publisher and legacy companion see independent toggles.
  const rattorneyConfigDir = join(xdgConfig, "rattorney")
  mkdirSync(rattorneyConfigDir, { recursive: true })
  const rattorneyConfigFile = join(rattorneyConfigDir, "config.json")
  writeFileSync(
    rattorneyConfigFile,
    JSON.stringify({ features: { requests: false, tasks: false }, store: { backend: "remote", offline_cache: true } }),
    "utf8",
  )
  writeFileSync(
    toolsFile,
    JSON.stringify({
      version: 1,
      tools: {
        rattorney: {
          enabled: true,
          governedBy: "rizzstructions",
          rizzdeck: bundledRizzdeck,
          configFiles: [rattorneyConfigFile],
        },
      },
    }),
    "utf8",
  )

  const refs = loadBundledContractContributionRefs()
  assert.ok(refs.offlineMode, "bundled rizzplay must carry rattorney/offline-mode")
  assert.equal(refs.offlineMode.ref, OFFLINE_MODE_CONTRIBUTION_REF)

  const postPrompt = async (url: string, session: string, eventId: string, prompt: string) => {
    const res = await fetch(`${url}/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        program: "claude-code",
        session,
        moments: ["prompt"],
        commitMode: "handoff",
        eventId,
        eventKind: "prompt",
        overrides: { prompt },
      }),
    })
    const json = (await res.json()) as {
      handoff: {
        epoch: number
        sayText: string
        placedPrompts: { id: string; form: string; text: string }[]
        deferredOrigins: string[]
        placedWithdrawals: unknown[]
      }
    }
    await fetch(`${url}/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ program: "claude-code", session, eventId, epoch: json.handoff.epoch, sayStatus: "emitted" }),
    })
    return json.handoff
  }

  // Scenario A: transient -> sustained -> nudge -> recovery -> silent, with requests & tasks disabled independently!
  const service1 = await startRizzstructionsService({ configDir, port: 0, announce: false, env })
  try {
    env.RIZZSTRUCTIONS_SERVICE_URL = service1.url
    const store = new DegradableMemoryStore()
    const engine = new RequestContractEngine(store)
    let now = Date.now()
    const publisher = createContractPublisher({
      engine,
      store,
      program: "claude-code",
      env,
      // Explicitly disable requests feature toggle to prove offline-mode stays independent of request/task toggles.
      features: { requests: false },
      contributionContract: 1,
      now: () => now,
    })

    await engine.recordPrompt({ session: "ses-outage", prompt: "Check build" })

    // 1. Transient outage (10 s) -> silent.
    const blipSince = new Date(now).toISOString()
    store.degraded = true
    store.offlineSince = blipSince
    now += 10_000
    await publisher.publish("ses-outage")
    const hBlip = await postPrompt(service1.url, "ses-outage", "o-1", "Check build")
    assert.equal(hBlip.placedPrompts.some((p) => p.id === "offline-mode"), false)
    assert.equal(hBlip.placedPrompts.some((p) => p.id === "request-reading"), false, "requests toggle off suppresses request-reading")

    // 2. Sustained outage (35 s total) -> full offline guidance; Turn 2 -> shortened nudge.
    now += 25_000
    await publisher.publish("ses-outage")
    const hFull = await postPrompt(service1.url, "ses-outage", "o-2", "Continue")
    const fullPrompt = hFull.placedPrompts.find((p) => p.id === "offline-mode")
    assert.ok(fullPrompt, "sustained outage must emit offline-mode even when features.requests is false")
    assert.equal(fullPrompt.form, "full")
    assert.match(fullPrompt.text, /local SQLite/)
    assert.ok(fullPrompt.text.includes(blipSince))
    assert.ok(fullPrompt.text.includes(BOARD_HEALTH_CHECK_COMMAND))

    now += 10_000
    await publisher.publish("ses-outage")
    const hNudge = await postPrompt(service1.url, "ses-outage", "o-3", "Next step")
    const nudgePrompt = hNudge.placedPrompts.find((p) => p.id === "offline-mode")
    assert.ok(nudgePrompt)
    assert.equal(nudgePrompt.form, "nudge")
    assert.match(nudgePrompt.text, /^Offline mode \(down since /m)

    // 3. Board recovers -> one-shot recovery notice; Turn 4 -> silent (0 tokens, 0 withdrawals).
    store.degraded = false
    store.offlineSince = undefined
    now += 10_000
    await publisher.publish("ses-outage")
    const hRec = await postPrompt(service1.url, "ses-outage", "o-4", "Back online")
    const recPrompt = hRec.placedPrompts.find((p) => p.id === "offline-mode")
    assert.ok(recPrompt, "first prompt after real outage must announce recovery")
    assert.match(recPrompt.text, /The remote server answers again/)
    assert.ok(recPrompt.text.includes(blipSince))

    now += 10_000
    await publisher.publish("ses-outage")
    const hQuiet = await postPrompt(service1.url, "ses-outage", "o-5", "Normal work")
    assert.equal(hQuiet.placedPrompts.some((p) => p.id === "offline-mode"), false)
    assert.deepEqual(hQuiet.placedWithdrawals, [])
  } finally {
    await service1.close()
  }

  // Scenario B: Queued offline message overtaken by recovery BEFORE delivery -> dropped with ZERO recovery notice!
  const qConfigDir = join(root, "playbook-queued")
  mkdirSync(qConfigDir, { recursive: true })
  const fillerReminders = [
    {
      id: "big-filler-1",
      title: "Big filler 1",
      priority: "critical",
      forms: { full: "X".repeat(6900), brief: "Big filler 1 brief.", nudge: "Big filler 1." },
    },
    ...Array.from({ length: 16 }, (_, idx) => ({
      id: `pad-filler-${idx + 1}`,
      title: `Pad ${idx + 1}`,
      priority: "critical",
      forms: { full: "Y".repeat(16), brief: `P${idx + 1}`, nudge: `P${idx + 1}` },
    })),
  ]
  writeFileSync(join(qConfigDir, "targets.json"), JSON.stringify({ general: { reminders: fillerReminders }, targets: {} }), "utf8")

  const service2 = await startRizzstructionsService({ configDir: qConfigDir, port: 0, announce: false, env })
  try {
    env.RIZZSTRUCTIONS_SERVICE_URL = service2.url
    const store = new DegradableMemoryStore()
    const engine = new RequestContractEngine(store)
    let now = Date.now()
    const outageSince = new Date(now - DEFAULT_MIN_OUTAGE_MS - 5_000).toISOString()
    store.degraded = true
    store.offlineSince = outageSince

    const publisher = createContractPublisher({
      engine,
      store,
      program: "claude-code",
      env,
      features: { requests: false },
      contributionContract: 1,
      now: () => now,
    })

    await engine.recordPrompt({ session: "ses-overtaken", prompt: "Turn 1 during outage" })
    await publisher.publish("ses-overtaken")

    // Turn 1: critical filler fills the prompt budget so offline-mode is deferred into the pending queue!
    const q1 = await postPrompt(service2.url, "ses-overtaken", "q-1", "Turn 1 during outage")
    assert.equal(q1.placedPrompts.some((p) => p.id === "offline-mode"), false, "offline-mode must be deferred on Turn 1")
    assert.ok(q1.deferredOrigins.includes("offline-mode"), "offline-mode must sit in deferred queue")

    // Board recovers BEFORE Turn 2 -> rattorney withdraws offline-mode without emitting a recovery notice!
    store.degraded = false
    store.offlineSince = undefined
    now += 5_000
    await publisher.publish("ses-overtaken")

    // Turn 2: budget is free (filler already in context), yet stale queued offline-mode is DROPPED and zero recovery notice fires!
    const q2 = await postPrompt(service2.url, "ses-overtaken", "q-2", "Turn 2 after recovery")
    assert.equal(q2.placedPrompts.some((p) => p.id === "offline-mode"), false, "stale queued offline-mode must be dropped and no spurious recovery notice may fire")
    assert.doesNotMatch(q2.sayText, /Offline mode|board answers again/i)
    assert.deepEqual(q2.placedWithdrawals, [])
  } finally {
    await service2.close()
  }
})

test("unavailable guidance service: publisher fails open and rattorney write guard retains previous refusal behaviour", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rat-offline-down-svc-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // Point RIZZSTRUCTIONS_SERVICE_URL at a loopback port with nothing listening.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_STATE_HOME: join(root, "state"),
    RIZZSTRUCTIONS_SERVICE_URL: "http://127.0.0.1:1",
    RIZZSTRUCTIONS_CONTRIBUTION_CONTRACT: "1",
  }

  const store = new DegradableMemoryStore()
  store.degraded = true
  store.offlineSince = new Date(Date.now() - DEFAULT_MIN_OUTAGE_MS - 5_000).toISOString()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses-no-rizz", prompt: "Modify src/index.ts" })

  // 1. Contract publisher fails open cleanly without throwing even while board is offline and rizzstructions is down.
  const publisher = createContractPublisher({ engine, store, program: "claude-code", env, timeoutMs: 200 })
  await assert.doesNotReject(() => publisher.publish("ses-no-rizz"))
  assert.match(standaloneContractCueText("ses-no-rizz"), /read_request/)

  // 2. Write guard still refuses unread writes identically when rizzstructions is unavailable.
  const actions = await evaluateWriteGates({
    engine,
    ide: "claude-code",
    sessionId: "ses-no-rizz",
    tool: "edit",
    bareTool: "edit",
    input: { filePath: join(root, "src/index.ts") },
    checkout: { dir: root, repoRoot: root },
    features: DEFAULT_FEATURES,
    focusEnv: env,
    warnings: createSessionWarningStore(),
    warnedOverlaps: new Set(),
    resolveFacts: () => undefined,
    guardModeOf: () => "off",
    checkoutGuardModeOf: () => "off",
    parallelWorkNotices: async () => [],
  })
  assert.equal(actions.length, 1)
  assert.equal(actions[0]?.kind, "refuse")
  assert.match((actions[0] as { reason: string }).reason, /read_request|reading/i)
})
