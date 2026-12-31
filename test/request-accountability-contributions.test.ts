import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeAbilityCatalog, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { compileRizzplay, rizzplayPath, writeStoredRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import { createContractPublisher } from "../src/adapters/contract-publisher.js"
import type { ContractStateSnapshot } from "../src/adapters/contract-state.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { rizzstructionsServiceInfo } from "../src/core/task-focus-publish.js"
import {
  MAX_FULL_ROW_BYTES,
  evaluateAccountabilityCardGuidance,
} from "../src/guidance/accountability-card-policy.js"
import {
  ACCOUNTABILITY_CARD_CONTRIBUTION_ID,
  ACCOUNTABILITY_CARD_CONTRIBUTION_REF,
  REQUEST_READING_CONTRIBUTION_ID,
  REQUEST_READING_CONTRIBUTION_REF,
  buildContractContributionRequests,
  bundledRattorneyRizzplayPath,
  loadBundledContractContributionRefs,
  nextContributionRevision,
} from "../src/guidance/contract-contributions.js"
import {
  bareSessionId,
  evaluateRequestReadingGuidance,
} from "../src/guidance/request-reading-policy.js"
import { loadRattorneyRizzdeck, rattorneyRizzdeckContext } from "../src/skills/deck.js"
import { MemoryStore } from "../src/store/memory.js"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const RIZZSTRUCTIONS_DIST_ENTRY = resolve(THIS_DIR, "../../../rizzstructions/dist/src/index.js")

test("request-reading-policy.ts: decides reading eligibility, strips session prefixes, and adapts inline focus menu size", (t) => {
  assert.equal(bareSessionId("claude-code/ses-123"), "ses-123")
  assert.equal(bareSessionId("ses-plain"), "ses-plain")
  assert.equal(bareSessionId("   "), undefined)

  // Withdraws when missing, chat-only, or outside phase=reading.
  assert.equal(evaluateRequestReadingGuidance(undefined).action, "withdraw")
  assert.equal(evaluateRequestReadingGuidance({ phase: "reading", isChatOnly: true }).action, "withdraw")
  assert.equal(evaluateRequestReadingGuidance({ phase: "working", isChatOnly: false }).action, "withdraw")
  assert.equal(evaluateRequestReadingGuidance({ phase: "validated", isChatOnly: false }).action, "withdraw")

  // Compact focus catalog (<= 240 chars) is embedded inline; oversized catalog points to focus_work.
  const dir = mkdtempSync(join(tmpdir(), "rat-reading-policy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { CMONIQ_WORK_FOCUS_STATE_DIR: dir } as NodeJS.ProcessEnv
  writeAbilityCatalog(["target:babel", "domain:testing-and-reliability"], env, {
    "babel-dev": ["target:babel", "domain:testing-and-reliability"],
  })

  const compact = evaluateRequestReadingGuidance({
    phase: "reading",
    isChatOnly: false,
    sessionId: "claude-code/11111111-2222-3333-4444-555555555555",
    env,
  })
  assert.equal(compact.action, "publish")
  assert.match(compact.facts.recordLine, /11111111-2222-3333-4444-555555555555/)
  assert.doesNotMatch(compact.facts.recordLine, /claude-code\//)
  assert.match(compact.facts.focusLine, /Focus profiles: babel-dev\./)
  assert.match(compact.facts.focusMenu, /Project handbooks: target:babel\./)

  const largeAbilities = [
    ...Array.from({ length: 8 }, (_, i) => `target:project-${i}`),
    ...Array.from({ length: 10 }, (_, i) => `domain:craft-domain-${i}`),
  ]
  const largeProfiles = Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [`audit-profile-${i}`, ["domain:craft-domain-0"]]),
  )
  writeAbilityCatalog(largeAbilities, env, largeProfiles)

  const oversized = evaluateRequestReadingGuidance({
    phase: "reading",
    isChatOnly: false,
    sessionId: "ses-big",
    env,
  })
  assert.equal(oversized.action, "publish")
  assert.match(oversized.facts.focusLine, /see `focus_work` for available options/)
  assert.doesNotMatch(oversized.facts.focusLine, /audit-profile-0/)
  assert.equal(oversized.facts.focusMenu, "")
})

test("accountability-card-policy.ts: formats current marker, mood/disclosure, and bounds 14 long requests within 4096 B", () => {
  assert.equal(evaluateAccountabilityCardGuidance(undefined).action, "withdraw")
  assert.equal(evaluateAccountabilityCardGuidance({ activeRequests: [], requests: [] }).action, "withdraw")

  const decision = evaluateAccountabilityCardGuidance({
    message: {
      selfDisclosure: "Values dependable commit gates.",
      mood: [{ target: "gate", sentiment: "frustrated" }],
    },
    activeRequests: [
      {
        meaning: "Repair the invoice",
        expectedResult: "total is right",
        higherGoal: "accurate billing",
        ambiguity: { text: "rounding mode", verdict: "unimportant" },
        phase: "working",
      },
      {
        meaning: "Translate the page",
        phase: "working",
        current: true,
      },
    ],
  })
  assert.equal(decision.action, "publish")
  assert.equal(decision.facts.activeCount, 2)
  assert.match(decision.facts.rows[0]!, /- \[working\] Repair the invoice → expected: total is right \(goal: accurate billing\) \[ambiguity \(unimportant\): rounding mode\]/)
  assert.match(decision.facts.rows[1]!, /- \[working\] \*\*← current\*\* Translate the page/)
  assert.match(decision.facts.nudgeRows[1]!, /^← current Translate the page$/)
  assert.match(decision.facts.contextBlock, /User mood: gate: frustrated/)
  assert.match(decision.facts.contextBlock, /User context: Values dependable commit gates\./)

  // Stress test: 14 very long active requests stay within the 4096 B facts cap and 512 B item cap while naming every request.
  const names = Array.from({ length: 14 }, (_, idx) => `Request number ${idx + 1}`)
  const many = evaluateAccountabilityCardGuidance({
    activeRequests: names.map((name) => ({
      meaning: `${name}: ${"a long description ".repeat(30)}`,
      expectedResult: "it works ".repeat(40),
      phase: "working",
    })),
  })
  assert.equal(many.action, "publish")
  assert.equal(many.facts.activeCount, 14)
  const totalBytes = Buffer.byteLength(JSON.stringify(many.facts), "utf8")
  assert.ok(totalBytes <= 4096, `expected facts JSON <= 4096 bytes, got ${totalBytes}`)
  for (const list of [many.facts.rows, many.facts.briefRows, many.facts.nudgeRows]) {
    assert.equal(list.length, 14)
    for (let i = 0; i < names.length; i += 1) {
      assert.ok(Buffer.byteLength(list[i]!, "utf8") <= MAX_FULL_ROW_BYTES + 32)
      assert.ok(list[i]!.includes(names[i]!), `missing ${names[i]} in "${list[i]}"`)
    }
  }
})

test("contract-contributions.ts: loads bundled rizzplay digests, keeps revisions monotonic, and respects independent feature toggles", () => {
  const rizzplayFile = bundledRattorneyRizzplayPath()
  assert.ok(rizzplayFile && existsSync(rizzplayFile), "bundled rizzplay/rattorney.json must exist")
  const refs = loadBundledContractContributionRefs(rizzplayFile)
  assert.equal(refs.requestReading?.ref, REQUEST_READING_CONTRIBUTION_REF)
  assert.match(refs.requestReading?.digest ?? "", /^sha256:[a-f0-9]{64}$/)
  assert.equal(refs.accountabilityCard?.ref, ACCOUNTABILITY_CARD_CONTRIBUTION_REF)
  assert.match(refs.accountabilityCard?.digest ?? "", /^sha256:[a-f0-9]{64}$/)

  const rev1 = nextContributionRevision(1_700_000_000_000)
  const rev2 = nextContributionRevision(1_700_000_000_000)
  assert.ok(rev2 > rev1, "monotonic revision must strictly increment even within the same millisecond")

  const readingSnap: ContractStateSnapshot = {
    phase: "reading",
    isChatOnly: false,
    requests: [],
    activeRequests: [{ meaning: "Check billing", expectedResult: "tests green", phase: "working", current: true }],
    paths: [],
    settled: [],
  }

  // features.requests: false emits zero contribution requests.
  assert.deepEqual(
    buildContractContributionRequests({
      program: "claude-code",
      session: "ses-off",
      snapshot: readingSnap,
      features: { requests: false },
    }),
    [],
  )

  // features.requests: true emits both request-reading and accountability-card envelopes.
  const envelopes = buildContractContributionRequests({
    program: "claude-code",
    session: "ses-on",
    snapshot: readingSnap,
    features: { requests: true },
  })
  assert.equal(envelopes.length, 2)
  assert.equal(envelopes[0]!.contribute.id, REQUEST_READING_CONTRIBUTION_ID)
  assert.equal(envelopes[1]!.contribute.id, ACCOUNTABILITY_CARD_CONTRIBUTION_ID)

  // Compiled rizzplay respects independent requests vs tasks toggles.
  const deck = loadRattorneyRizzdeck()
  const requestsOffTasksOn = compileRizzplay(
    deck,
    rattorneyRizzdeckContext({
      config: { store: { backend: "local" } } as never,
      features: { ...DEFAULT_FEATURES, requests: false, tasks: true },
      tools: {},
      ide: "claude-code",
    }),
  )
  assert.equal(
    (requestsOffTasksOn.contributions ?? []).some((c) => c.id === REQUEST_READING_CONTRIBUTION_ID || c.id === ACCOUNTABILITY_CARD_CONTRIBUTION_ID),
    false,
    "requests: false must exclude request-reading and accountability-card contributions",
  )
  assert.ok(
    requestsOffTasksOn.skills.some((s) => s.id === "manage-tasks"),
    "tasks: true must remain intact when requests: false",
  )

  const requestsOnTasksOff = compileRizzplay(
    deck,
    rattorneyRizzdeckContext({
      config: { store: { backend: "local" } } as never,
      features: { ...DEFAULT_FEATURES, requests: true, tasks: false },
      tools: {},
      ide: "claude-code",
    }),
  )
  assert.equal(
    (requestsOnTasksOff.contributions ?? []).filter((c) => c.id === REQUEST_READING_CONTRIBUTION_ID || c.id === ACCOUNTABILITY_CARD_CONTRIBUTION_ID).length,
    2,
    "requests: true must keep request-reading and accountability-card contributions when tasks: false",
  )
  assert.equal(
    requestsOnTasksOff.skills.some((s) => s.id === "manage-tasks"),
    false,
    "tasks: false must remain independent of requests: true",
  )
})

test("contract-publisher falls back cleanly to legacy contract-only publication for pre-contract rizzstructions", async (t) => {
  const received: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    req.on("end", () => {
      if (req.method === "POST") {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  t.after(() => server.close())
  const port = (server.address() as { port: number }).port

  const dir = mkdtempSync(join(tmpdir(), "rat-precontract-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, "service.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid }),
  )

  const env = { ...process.env, RIZZSTRUCTIONS_STATE_DIR: dir }
  assert.equal(rizzstructionsServiceInfo(env)?.contributionContract, undefined)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses-legacy", prompt: "Fix bug" })
  const publisher = createContractPublisher({ engine, store, program: "claude-code", env, features: { requests: true } })
  await publisher.publish("ses-legacy")

  assert.equal(received.length, 1, "pre-contract service must receive only legacy namespace: contract")
  assert.equal(received[0]!.namespace, "contract")
  assert.equal("contribute" in received[0]!, false)
})

test("end-to-end replay against live rizzstructions: unread, read, focused, changed, closed, turns, restart, compaction, toggles, and session isolation", async (t) => {
  if (!existsSync(RIZZSTRUCTIONS_DIST_ENTRY)) {
    t.skip(`rizzstructions dist not built at ${RIZZSTRUCTIONS_DIST_ENTRY}`)
    return
  }

  const rizz = (await import(pathToFileURL(RIZZSTRUCTIONS_DIST_ENTRY).href)) as {
    startRizzstructionsService: (opts: {
      configDir: string
      memoryDir: string
      contractFile: string
      port: number
      announce: boolean
      env: NodeJS.ProcessEnv
    }) => Promise<{ url: string; close(): Promise<void> }>
  }

  const dir = mkdtempSync(join(tmpdir(), "rat-live-contrib-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configDir = join(dir, "config")
  const stateDir = join(dir, "state")
  const memoryDir = join(dir, "memory")
  const contractFile = join(dir, "contracts.json")
  const xdgConfig = join(dir, "xdg-config")
  const xdgState = join(dir, "xdg-state")
  const focusStateDir = join(dir, "focus-state")
  for (const d of [configDir, stateDir, memoryDir, xdgConfig, xdgState, focusStateDir]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(join(configDir, "targets.json"), JSON.stringify({ general: { reminders: [] }, targets: {} }))
  writeAbilityCatalog(["target:demo", "domain:testing-and-reliability"], { CMONIQ_WORK_FOCUS_STATE_DIR: focusStateDir })

  // Install compiled bundled rattorney rizzplay into rizzstructions's rizzplay store.
  const bundledFile = bundledRattorneyRizzplayPath()!
  const bundledRizzdeck = resolve(dirname(bundledFile), "../rizzdeck")
  const bundledRizzplay = JSON.parse(readFileSync(bundledFile, "utf8")) as Rizzplay
  const toolsFile = join(xdgConfig, "cmoniq-tools.json")
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    CMONIQ_TOOLS_FILE: toolsFile,
    CMONIQ_WORK_FOCUS_STATE_DIR: focusStateDir,
    RIZZSTRUCTIONS_STATE_DIR: stateDir,
    RIZZSTRUCTIONS_CONFIG_DIR: configDir,
    RIZZSTRUCTIONS_SERVICE_AUTOSTART: "0",
  }
  const storedPath = rizzplayPath(baseEnv, "rattorney", "any")
  writeStoredRizzplay(storedPath, {
    tool: "rattorney",
    surface: "any",
    inputHash: bundledRizzplay.inputHash,
    compiledAt: new Date().toISOString(),
    rizzplay: bundledRizzplay,
  })
  const writeToolsRegistry = (rattorneyEnabled: boolean) => {
    writeFileSync(
      toolsFile,
      JSON.stringify({
        version: 1,
        tools: {
          rattorney: {
            package: "@cmoniq/cmoniq-rattorney",
            enabled: rattorneyEnabled,
            governedBy: "rizzstructions",
            rizzdeck: bundledRizzdeck,
            rizzplays: [storedPath],
          },
        },
      }),
    )
  }
  writeToolsRegistry(true)

  const startService = () =>
    rizz.startRizzstructionsService({
      configDir,
      memoryDir,
      contractFile,
      port: 0,
      announce: false,
      env: baseEnv,
    })

  const askAndConfirm = async (
    url: string,
    session: string,
    eventId: string,
    moments: readonly string[] = ["prompt"],
    eventKind: string = "prompt",
  ): Promise<{
    readonly deliveries: Array<{ id: string; owner: string; form: string; text: string }>
    readonly sayText: string
  }> => {
    const res = await fetch(`${url}/event`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        program: "claude-code",
        session,
        moments,
        commitMode: "handoff",
        eventId,
        eventKind,
        configDir,
      }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      deliveries: Array<{ id: string; owner: string; form: string; text: string }>
      handoff?: { epoch: number; sayText: string; awaitsConfirmation: boolean }
    }
    if (body.handoff?.awaitsConfirmation) {
      const hRes = await fetch(`${url}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          program: "claude-code",
          session,
          eventId,
          epoch: body.handoff.epoch,
          ...(body.handoff.sayText ? { sayStatus: "emitted", sayBoundary: "stdout-write" } : {}),
        }),
      })
      assert.equal(hRes.status, 200)
    }
    return { deliveries: body.deliveries, sayText: body.handoff?.sayText ?? "" }
  }

  let service = await startService()
  try {
    const publishEnv = (url: string): NodeJS.ProcessEnv => ({
      ...baseEnv,
      RIZZSTRUCTIONS_SERVICE_URL: url,
      RIZZSTRUCTIONS_CONTRIBUTION_CONTRACT: "1",
    })

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const makePublisher = (url: string, requestsEnabled = true) =>
      createContractPublisher({
        engine,
        store,
        program: "claude-code",
        env: publishEnv(url),
        features: { requests: requestsEnabled },
      })

    // 1. UNREAD: Turn 1 records prompt -> request-reading speaks full (owner=rattorney, zero double emission), no card yet.
    await engine.recordPrompt({ session: "ses-alpha", prompt: "Fix billing total and translate header" })
    await makePublisher(service.url).publish("ses-alpha")

    const unread = await askAndConfirm(service.url, "ses-alpha", "ev-1")
    const readingDeliveries = unread.deliveries.filter((d) => d.id === "request-reading")
    assert.equal(readingDeliveries.length, 1, "must deliver request-reading exactly once (zero double emission)")
    assert.equal(readingDeliveries[0]!.owner, "rattorney", "active contribution must supersede legacy request-contract rule")
    assert.equal(readingDeliveries[0]!.form, "full")
    assert.match(readingDeliveries[0]!.text, /Four-ears request reading/)
    assert.match(readingDeliveries[0]!.text, /ses-alpha/)
    assert.match(readingDeliveries[0]!.text, /Project handbooks: target:demo\./)
    assert.equal(unread.deliveries.some((d) => d.id === "accountability-card"), false)

    // 2. READ: read_request records two requests -> request-reading withdraws silently; accountability-card speaks full!
    const readRec = await engine.recordReading({
      session: "ses-alpha",
      "self-disclosure": "Values accurate invoice totals before shipping.",
      mood: [{ target: "billing", sentiment: "emphatic" }],
      requests: [
        { title: "Fix billing", "requested-action": "Fix billing total", "expected-result": "invoice sum matches" },
        { title: "Translate header", "requested-action": "Translate header", "expected-result": "French header shown" },
      ],
    })
    assert.equal(readRec.ok, true, readRec.message)
    await makePublisher(service.url).publish("ses-alpha")

    const afterRead = await askAndConfirm(service.url, "ses-alpha", "ev-2")
    assert.equal(afterRead.deliveries.some((d) => d.id === "request-reading"), false, "reading cue must stop after read_request")
    const cardsAfterRead = afterRead.deliveries.filter((d) => d.id === "accountability-card")
    assert.equal(cardsAfterRead.length, 1, "must deliver accountability-card exactly once")
    assert.equal(cardsAfterRead[0]!.owner, "rattorney")
    assert.equal(cardsAfterRead[0]!.form, "full")
    assert.match(cardsAfterRead[0]!.text, /Fix billing total → expected: invoice sum matches/)
    assert.match(cardsAfterRead[0]!.text, /Translate header → expected: French header shown/)
    assert.match(cardsAfterRead[0]!.text, /User mood: billing: emphatic/)
    assert.match(cardsAfterRead[0]!.text, /User context: Values accurate invoice totals before shipping\./)

    // 3. UNCHANGED NEXT TURN: shortened nudge form!
    const secondTurnCard = await askAndConfirm(service.url, "ses-alpha", "ev-3")
    const nudgeCard = secondTurnCard.deliveries.find((d) => d.id === "accountability-card")
    assert.ok(nudgeCard, "accountability-card must speak shortened nudge on unchanged turn")
    assert.equal(nudgeCard.form, "nudge")
    assert.match(nudgeCard.text, /Fix billing total \| Translate header/)
    assert.doesNotMatch(nudgeCard.text, /invoice sum matches/, "shortened nudge omits expected-result")

    // 4a. FOCUSED: focus request 1 while request 2 stays open -> full card returns marking ← current!
    const req1Id = readRec.record!.requests[0]!.id
    const req2Id = readRec.record!.requests[1]!.id
    writeFocus(
      "ses-alpha",
      {
        abilities: ["target:demo"],
        requests: [req1Id],
        setAt: Date.now(),
        toolCalls: 0,
      },
      publishEnv(service.url),
    )
    await makePublisher(service.url).publish("ses-alpha")

    const afterFocus = await askAndConfirm(service.url, "ses-alpha", "ev-4a")
    const focusedCard = afterFocus.deliveries.find((d) => d.id === "accountability-card")
    assert.ok(focusedCard)
    assert.equal(focusedCard.form, "full")
    assert.match(focusedCard.text, /\*\*← current\*\* Fix billing total/)
    assert.match(focusedCard.text, /Translate header/)

    // 4b. CHANGED: refine request 1 via continuation and add a second request -> full card updates expected-result!
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
    await engine.recordPrompt({ session: "ses-alpha", prompt: "Also include tax line in billing total and update footer" })
    const refinedRec = await engine.recordReading({
      session: "ses-alpha",
      requests: [
        {
          title: "Refine billing",
          continues: req1Id,
          "requested-action": "Fix billing total with tax line",
          "expected-result": "invoice sum and tax line match",
        },
        {
          title: "Update footer",
          "requested-action": "Update invoice footer",
          "expected-result": "footer matches tax line",
        },
      ],
    })
    assert.equal(refinedRec.ok, true, refinedRec.message)
    const refinedReqId = refinedRec.record!.requests[0]!.id
    const footerReqId = refinedRec.record!.requests[1]!.id
    writeFocus(
      "ses-alpha",
      {
        abilities: ["target:demo"],
        requests: [refinedReqId],
        setAt: Date.now(),
        toolCalls: 0,
      },
      publishEnv(service.url),
    )
    await makePublisher(service.url).publish("ses-alpha")

    const afterChange = await askAndConfirm(service.url, "ses-alpha", "ev-4")
    const changedCard = afterChange.deliveries.find((d) => d.id === "accountability-card")
    assert.ok(changedCard)
    assert.equal(changedCard.form, "full")
    assert.match(changedCard.text, /\*\*← current\*\* Fix billing total with tax line/)
    assert.match(changedCard.text, /invoice sum and tax line match/)
    assert.match(changedCard.text, /Update invoice footer/)

    // 5. SESSION ISOLATION: concurrent ses-beta with its own request never sees ses-alpha's requests and vice versa!
    await engine.recordPrompt({ session: "ses-beta", prompt: "Audit cache headers" })
    await engine.recordReading({
      session: "ses-beta",
      requests: [{ title: "Audit cache", "requested-action": "Audit cache headers", "expected-result": "headers verified" }],
    })
    await makePublisher(service.url).publish("ses-beta")

    const betaTurn = await askAndConfirm(service.url, "ses-beta", "ev-b1")
    const betaCard = betaTurn.deliveries.find((d) => d.id === "accountability-card")
    assert.ok(betaCard)
    assert.match(betaCard.text, /Audit cache headers/)
    assert.doesNotMatch(betaCard.text, /Fix billing/)
    assert.doesNotMatch(betaCard.text, /Translate header/)

    // 6. SERVICE RESTART + COMPACTION: restart rizzstructions WITHOUT re-publishing -> ses-beta still gets nudge, then full after compaction!
    await service.close()
    service = await startService()

    const betaAfterRestart = await askAndConfirm(service.url, "ses-beta", "ev-b2")
    const betaRestartCard = betaAfterRestart.deliveries.find((d) => d.id === "accountability-card")
    assert.ok(betaRestartCard, "accountability-card must survive rizzstructions service restart")
    assert.equal(betaRestartCard.form, "nudge")
    assert.match(betaRestartCard.text, /Audit cache headers/)

    const betaCompaction = await askAndConfirm(service.url, "ses-beta", "ev-b3", ["compaction"], "compaction")
    const betaCompCard = betaCompaction.deliveries.find((d) => d.id === "accountability-card")
    assert.ok(betaCompCard, "accountability-card must speak full again after compaction")
    assert.equal(betaCompCard.form, "full")
    assert.match(betaCompCard.text, /Audit cache headers → expected: headers verified/)

    // 7. CLOSED: validate all open requests of ses-alpha -> accountability-card stops cleanly!
    await engine.recordValidation({ session: "ses-alpha", requestId: req1Id, verdict: "completed", evidence: "sum verified" })
    await engine.recordValidation({ session: "ses-alpha", requestId: req2Id, verdict: "completed", evidence: "French verified" })
    await engine.recordValidation({ session: "ses-alpha", requestId: refinedReqId, verdict: "completed", evidence: "tax verified" })
    await engine.recordValidation({ session: "ses-alpha", requestId: footerReqId, verdict: "completed", evidence: "footer verified" })
    await makePublisher(service.url).publish("ses-alpha")

    const afterClosed = await askAndConfirm(service.url, "ses-alpha", "ev-5")
    assert.equal(afterClosed.deliveries.some((d) => d.id === "accountability-card"), false, "closed requests must silence card")

    // 8. TOOL-DISABLED: disabling rattorney in cmoniq-tools.json suppresses ses-beta's guidance cleanly.
    writeToolsRegistry(false)
    const betaDisabled = await askAndConfirm(service.url, "ses-beta", "ev-b4")
    assert.equal(betaDisabled.deliveries.some((d) => d.id === "accountability-card"), false)
    assert.equal(betaDisabled.deliveries.some((d) => d.id === "request-reading"), false)
  } finally {
    await service.close()
  }
})
