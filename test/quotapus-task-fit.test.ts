import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import {
  buildTaskObservationPayload,
  deriveTaskClass,
  pushTaskObservationToQuotapus,
  resolveQuotapusObservationTarget,
  type TaskObservationPayload,
} from "../src/core/quotapus-observations.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import { publishCatalog } from "./seed-focus-catalog.js"

const tempDirs: string[] = []
function makeTempDir(prefix = "rattorney-fit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("rattorney quotapus task observations on close_task (SRQ-RAT-233)", () => {
  it("derives normalized taskClass from class:* tag, chain, or general fallback", () => {
    assert.equal(deriveTaskClass({ chain: "audit-plans", tags: ["area:ui", "class:Bugfix"] }), "bugfix")
    assert.equal(deriveTaskClass({ chain: "Audit-Plans", tags: ["area:ui"] }), "audit-plans")
    assert.equal(deriveTaskClass({}), "general")
  })

  it("pushes strictly non-sensitive observation JSON with auth header on completed close_task to real HTTP server", async () => {
    const received: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = []
    const mockQuotapus = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      received.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => mockQuotapus.listen(0, "127.0.0.1", resolve))
    const addr = mockQuotapus.address()
    assert.ok(addr && typeof addr === "object")
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const store = new MemoryStore()
      await store.init()
      let shareReading = 0.72
      const testApiToken = "test-token-for-unit-test"
      const focusEnv = {
        ...process.env,
        ...publishCatalog(makeTempDir("rattorney-obs-cat-"), ["domain:general-development"]),
        RATTORNEY_QUOTAPUS_URL: baseUrl,
        QUOTAPUS_API_TOKEN: testApiToken,
      }
      const engine = new WorkEngine(
        store,
        async () => ({ state: "known", shareLeft: shareReading, readAt: "2026-12-31T18:00:00.000Z" }),
        { env: focusEnv, publishFocus: () => {} },
      )

      const created = await engine.createTask({
        project: "rattorney",
        title: "Sensitive title that must NEVER be sent",
        body: "Sensitive body with secret-like notes that must NEVER be sent",
        status: "open",
        chain: "quota-fit",
        tags: ["area:quota"],
        batch: { model: "MiniMax-M3.1", roomEstimate: 0.05 },
        taskFocus: [{ label: "Implement", abilities: ["domain:general-development"] }],
      })
      assert.equal(created.ok, true, created.detail)
      const taskId = created.value!.id

      const claimed = await engine.claimTask({
        taskId,
        sessionId: "ses_fit_obs_1",
        now: new Date("2026-12-31T18:00:00.000Z"),
      })
      assert.equal(claimed.ok, true, claimed.detail)
      const stepDone = await engine.updateFocusStep({
        taskId,
        action: "conclude",
        evidence: "implemented and tested",
        sessionId: "ses_fit_obs_1",
      })
      assert.equal(stepDone.ok, true, stepDone.detail)

      shareReading = 0.67
      const closed = await engine.closeTask({
        taskId,
        sessionId: "ses_fit_obs_1",
        resolution: "completed",
        now: new Date("2026-12-31T18:20:00.000Z"),
      })
      assert.equal(closed.ok, true)

      assert.equal(received.length, 1)
      assert.equal(received[0]!.path, "/v1/estimates/observations")
      assert.equal(received[0]!.auth, `Bearer ${testApiToken}`)

      const body = received[0]!.body
      const allowedKeys = new Set([
        "taskClass",
        "project",
        "sessionId",
        "subscription",
        "model",
        "measuredWeeklyShare",
        "startedAt",
        "finishedAt",
      ])
      for (const key of Object.keys(body)) {
        assert.ok(allowedKeys.has(key), `unexpected non-allowlisted key "${key}" in observation payload`)
      }
      assert.equal(body["taskClass"], "quota-fit")
      assert.equal(body["project"], "rattorney")
      assert.equal(body["sessionId"], "ses_fit_obs_1")
      assert.equal(body["subscription"], "minimax")
      assert.equal(body["model"], "MiniMax-M3.1")
      assert.ok(Math.abs(Number(body["measuredWeeklyShare"]) - 0.05) < 1e-9)
      assert.equal(body["startedAt"], "2026-12-31T18:00:00.000Z")
      assert.equal(body["finishedAt"], "2026-12-31T18:20:00.000Z")
      assert.equal(JSON.stringify(body).includes("Sensitive"), false)

      // Idempotent second close does NOT push a duplicate observation.
      const closedAgain = await engine.closeTask({
        taskId,
        sessionId: "ses_fit_obs_1",
        resolution: "completed",
      })
      assert.equal(closedAgain.ok, true)
      assert.equal(received.length, 1)
    } finally {
      await new Promise<void>((resolve) => mockQuotapus.close(() => resolve()))
    }
  })

  it("makes zero network calls when quotapus is absent, and fails open silently when unreachable or rejecting", async () => {
    const emptyToolsDir = makeTempDir("rattorney-no-qtp-")
    const emptyEnv: NodeJS.ProcessEnv = {
      CMONIQ_TOOLS_FILE: join(emptyToolsDir, "cmoniq-tools.json"),
      XDG_CONFIG_HOME: emptyToolsDir,
      HOME: emptyToolsDir,
    }
    assert.equal(resolveQuotapusObservationTarget(emptyEnv), undefined)

    let fetchCalls = 0
    const spyFetch: typeof fetch = (async () => {
      fetchCalls += 1
      return new Response("ok", { status: 200 })
    }) as typeof fetch

    const pushed = await pushTaskObservationToQuotapus(
      { taskClass: "general", project: "rattorney", sessionId: "ses_standalone" },
      { env: emptyEnv, fetchImpl: spyFetch },
    )
    assert.equal(pushed, false)
    assert.equal(fetchCalls, 0, "standalone setup without quotapus must make zero network calls")

    // Unreachable or HTTP 500 quotapus fails open silently without breaking closeTask.
    const store = new MemoryStore()
    await store.init()
    const engine = new WorkEngine(store, undefined, {
      env: { RATTORNEY_QUOTAPUS_URL: "http://127.0.0.1:9" },
      observationFetch: (async () => {
        fetchCalls += 1
        throw new Error("ECONNREFUSED")
      }) as typeof fetch,
    })
    const created = await engine.createTask({ project: "rattorney", title: "Offline close", status: "open" })
    assert.equal(created.ok, true)
    const closed = await engine.closeTask({
      taskId: created.value!.id,
      sessionId: "ses_offline_close",
      resolution: "completed",
    })
    assert.equal(closed.ok, true)
    assert.equal(fetchCalls, 1)
  })

  it("skips observations on non-completed resolutions, unbound sessions, and non-positive measuredUse", async () => {
    const pushed: TaskObservationPayload[] = []
    const store = new MemoryStore()
    await store.init()
    let share = 0.2
    const focusEnv = {
      ...process.env,
      ...publishCatalog(makeTempDir("rattorney-skip-cat-"), ["domain:general-development"]),
    }
    const engine = new WorkEngine(
      store,
      async () => ({ state: "known", shareLeft: share, readAt: "2026-12-31T19:00:00.000Z" }),
      { env: focusEnv, publishFocus: () => {}, taskObservationReporter: (obs) => { pushed.push(obs) } },
    )

    // 1. Declined task with session -> skipped.
    const tDeclined = await engine.createTask({ project: "rattorney", title: "Decline me", status: "open" })
    await engine.closeTask({ taskId: tDeclined.value!.id, sessionId: "ses_a", resolution: "declined" })
    assert.equal(pushed.length, 0)

    // 2. Completed task with NO bound session (no claim, no sessionId) -> skipped.
    const tUnbound = await engine.createTask({ project: "rattorney", title: "Unbound", status: "open" })
    await engine.closeTask({ taskId: tUnbound.value!.id, resolution: "completed" })
    assert.equal(pushed.length, 0)

    // 3. Batch task where weekly quota reset between claim (0.2) and close (0.9) -> omits invalid negative measuredWeeklyShare.
    const tReset = await engine.createTask({
      project: "rattorney",
      title: "Across reset",
      status: "open",
      batch: { model: "MiniMax-M3.1", roomEstimate: 0.05 },
      taskFocus: [{ label: "Implement", abilities: ["domain:general-development"] }],
    })
    assert.equal(tReset.ok, true, tReset.detail)
    assert.equal((await engine.claimTask({ taskId: tReset.value!.id, sessionId: "ses_reset" })).ok, true)
    assert.equal(
      (await engine.updateFocusStep({ taskId: tReset.value!.id, action: "conclude", evidence: "done", sessionId: "ses_reset" })).ok,
      true,
    )
    share = 0.9
    await engine.closeTask({ taskId: tReset.value!.id, sessionId: "ses_reset", resolution: "completed" })
    assert.equal(pushed.length, 1)
    assert.equal(pushed[0]!.sessionId, "ses_reset")
    assert.equal(pushed[0]!.measuredWeeklyShare, undefined)

    // Direct helper check for already-terminal task.
    const alreadyClosed = await engine.getTask(tReset.value!.id)
    assert.equal(buildTaskObservationPayload({ task: alreadyClosed!, before: alreadyClosed!, sessionId: "ses_reset" }), undefined)
  })
})

describe("GET /api/launch/options POST /v1/fit integration (SRQ-RAT-233, WF-RAT-03)", () => {
  async function seedLaunchWorld() {
    const workspace = makeTempDir("rattorney-fit-ui-")
    mkdirSync(join(workspace, ".git"), { recursive: true })
    mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
    mkdirSync(join(workspace, "packages", "demo-app"), { recursive: true })
    writeFileSync(
      join(workspace, ".reqcoon", "projects", "demo-app.json"),
      JSON.stringify({ system: { id: "demo-app", prefix: "DMO", root: "../../packages/demo-app" } }),
    )
    const store = new MemoryStore()
    await store.init()
    const focusEnv = {
      ...process.env,
      ...publishCatalog(makeTempDir("rattorney-ui-fit-cat-"), ["domain:general-development"]),
    }
    const engine = new WorkEngine(store, undefined, { env: focusEnv, publishFocus: () => {} })
    const batchTask = await engine.createTask({
      project: "demo-app",
      title: "Large refactor",
      status: "open",
      chain: "refactor",
      batch: { model: "MiniMax-M3.1", roomEstimate: 0.08 },
      taskFocus: [{ label: "Implement", abilities: ["domain:general-development"] }],
    })
    assert.equal(batchTask.ok, true, batchTask.detail)
    return { workspace, store, batchTask: batchTask.value! }
  }

  it("queries POST /v1/fit when taskId or size hint is supplied, surfaces per-provider canFinish & recommendedAlternatives, validates 400s, and degrades cleanly on 404", async () => {
    const { workspace, store, batchTask } = await seedLaunchWorld()
    const fakeBins: Record<string, string> = {
      ghostty: "/usr/bin/ghostty",
      bash: "/bin/bash",
      opencode: "/opt/bin/opencode",
      claude: "/opt/bin/claude",
      agy: "/opt/bin/agy",
      codex: "/opt/bin/codex",
    }
    const fitRequests: Array<Record<string, unknown>> = []
    let fitStatus = 200

    const fakeFetch: typeof fetch = (async (input, init) => {
      const url = String(input)
      if (url.endsWith("/v1/advise")) {
        return new Response(
          JSON.stringify({
            readAt: "2026-12-31T18:00:00.000Z",
            strategy: "weekly-pressure-first",
            recommended: [
              { rank: 1, subscription: "claude", label: "Claude", pool: "general", usableShareLeft: 0.04, fiveHourActive: true, reason: "4% left" },
              { rank: 2, subscription: "minimax", label: "MiniMax", pool: "general", usableShareLeft: 0.6, fiveHourActive: true, reason: "60% left" },
            ],
            excluded: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.endsWith("/v1/fit")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        fitRequests.push(body)
        if (fitStatus !== 200) return new Response("not found", { status: fitStatus })
        return new Response(
          JSON.stringify({
            evaluatedAt: "2026-12-31T18:00:00.000Z",
            verdict: "allow",
            canFinish: true,
            safetyFactor: 1.05,
            query: body,
            recommendedAlternatives: [
              {
                rank: 1,
                subscription: "minimax",
                label: "MiniMax",
                pool: "general",
                canFinish: true,
                verdict: "allow",
                requiredShare: 0.084,
                remaining5hShare: 0.25,
                remainingWeekShare: 0.6,
                tightWindow: null,
                reason: "fits minimax/general (need 8.40%; 5h remaining 25.00%, week remaining 60.00%)",
              },
            ],
            excluded: [
              {
                subscription: "claude",
                label: "Claude",
                pool: "general",
                verdict: "refuse_fit",
                tightWindow: "5h",
                requiredShare: 0.084,
                remaining5hShare: 0.03,
                remainingWeekShare: 0.4,
                nextResetAt: "2026-12-31T21:00:00.000Z",
                reason: "insufficient 5h quota on claude/general (need 8.40%, remaining 3.00%, resets 2026-12-31T21:00:00.000Z)",
              },
            ],
            reason: "best fitting provider is MiniMax / general",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "MiniMax-M3.1" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ subscriptions: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      env: {
        CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json",
        RATTORNEY_CONFIG_DIR: makeTempDir(),
        RATTORNEY_QUOTAPUS_URL: "http://127.0.0.1:18791",
      },
      launcher: { workspaceRoot: workspace, config: {}, resolveBinary: (cmd) => fakeBins[cmd] },
      launchOptions: {
        fetchImpl: fakeFetch,
        discoverCliModels: async (ide) =>
          ide === "opencode"
            ? [{ id: "minimax-coding-plan/MiniMax-M3.1", label: "MiniMax-M3.1", source: "cli", subscription: "minimax" }]
            : [{ id: "sonnet", label: "Claude Sonnet", source: "default", subscription: "claude" }],
      },
    })

    try {
      // 1. Without task/size hint -> no POST /v1/fit call.
      const plainRes = await fetch(`${server.url}api/launch/options`)
      assert.equal(plainRes.status, 200)
      const plainJson = (await plainRes.json()) as { quotapus: { fit?: unknown } }
      assert.equal(plainJson.quotapus.fit, undefined)
      assert.equal(fitRequests.length, 0)

      // 2. With taskId -> derives taskClass, project, and roomEstimate and returns per-provider canFinish + recommendedAlternatives.
      const taskRes = await fetch(`${server.url}api/launch/options?taskId=${encodeURIComponent(batchTask.id)}`)
      assert.equal(taskRes.status, 200)
      assert.equal(fitRequests.length, 1)
      assert.deepEqual(fitRequests[0], {
        taskClass: "refactor",
        project: "demo-app",
        roomEstimate: 0.08,
      })
      const taskJson = (await taskRes.json()) as {
        ides: Array<{ id: string; available: boolean; models: Array<{ id: string }> }>
        quotapus: {
          fit?: {
            state: string
            verdict?: string
            canFinish?: boolean
            providers: Array<{ subscription: string; ide?: string; canFinish: boolean; verdict: string; tightWindow: string | null }>
            recommendedAlternatives: Array<{ subscription: string; ide?: string; suggestedModel?: string; canFinish: boolean }>
          }
        }
      }
      assert.equal(taskJson.quotapus.fit?.state, "evaluated")
      assert.equal(taskJson.quotapus.fit?.verdict, "allow")
      const claudeFit = taskJson.quotapus.fit?.providers.find((p) => p.subscription === "claude")
      const minimaxFit = taskJson.quotapus.fit?.providers.find((p) => p.subscription === "minimax")
      assert.equal(claudeFit?.canFinish, false)
      assert.equal(claudeFit?.verdict, "refuse_fit")
      assert.equal(claudeFit?.tightWindow, "5h")
      assert.equal(claudeFit?.ide, "claude-code")
      assert.equal(minimaxFit?.canFinish, true)
      assert.equal(taskJson.quotapus.fit?.recommendedAlternatives.length, 1)
      assert.equal(taskJson.quotapus.fit?.recommendedAlternatives[0]?.ide, "opencode")
      assert.equal(taskJson.quotapus.fit?.recommendedAlternatives[0]?.suggestedModel, "minimax-coding-plan/MiniMax-M3.1")

      // 3. Explicit size hint + invalid query refusal (400).
      const sizeRes = await fetch(`${server.url}api/launch/options?size=L&project=demo-app`)
      assert.equal(sizeRes.status, 200)
      assert.deepEqual(fitRequests[1], { project: "demo-app", size: "L" })

      assert.equal((await fetch(`${server.url}api/launch/options?size=HUGE`)).status, 400)
      assert.equal((await fetch(`${server.url}api/launch/options?roomEstimate=2.5`)).status, 400)
      assert.equal((await fetch(`${server.url}api/launch/options?estimatedTokens=-10`)).status, 400)

      // 4. Older quotapus returning 404 on /v1/fit degrades cleanly with HTTP 200 and fit.state === "unavailable".
      fitStatus = 404
      const fallbackRes = await fetch(`${server.url}api/launch/options?size=M`)
      assert.equal(fallbackRes.status, 200)
      const fallbackJson = (await fallbackRes.json()) as { quotapus: { fit?: { state: string; reason: string } } }
      assert.equal(fallbackJson.quotapus.fit?.state, "unavailable")
      assert.match(fallbackJson.quotapus.fit?.reason ?? "", /404/)

      // 5. Browser Launch Composer helpers prefer fitting alternative IDE and build fit query URLs cleanly.
      const pagePrompt = (await import(new URL("../page/launch-prompt.js", import.meta.url).href)) as {
        buildLaunchOptionsUrl?: (force: boolean, taskIdsKey: string) => string
        pickDefaultLaunchSelection?: (
          payload: Record<string, unknown>,
          tasks: ReadonlyArray<Record<string, unknown>>,
        ) => { ide: string; model: string } | undefined
      }
      assert.equal(pagePrompt.buildLaunchOptionsUrl!(false, "task:1,task:2"), "/api/launch/options?taskIds=task%3A1%2Ctask%3A2")
      assert.equal(pagePrompt.buildLaunchOptionsUrl!(true, "task:1"), "/api/launch/options?refresh=1&taskIds=task%3A1")
      assert.equal(pagePrompt.buildLaunchOptionsUrl!(false, ""), "/api/launch/options")
      const picked = pagePrompt.pickDefaultLaunchSelection!(taskJson as unknown as Record<string, unknown>, [])
      assert.equal(picked?.ide, "opencode", "must prefer fitting alternative over non-fitting topSuggestion (claude)")
      assert.equal(picked?.model, "minimax-coding-plan/MiniMax-M3.1")

      // 6. Launch Session Composer renders per-provider fit chips, canFinish warning, and clickable fitting alternative buttons.
      interface StubNode {
        tagName: string
        className: string
        textContent: string
        title: string
        type: string
        disabled: boolean
        dataset: Record<string, string>
        children: StubNode[]
        listeners: Record<string, Array<() => void>>
        appendChild(c: StubNode): StubNode
        setAttribute(): void
        addEventListener(type: string, fn: () => void): void
        click(): void
      }
      const makeStub = (tag: string): StubNode => ({
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        title: "",
        type: "",
        disabled: false,
        dataset: {},
        children: [],
        listeners: {},
        appendChild(c) { this.children.push(c); return c },
        setAttribute() {},
        addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn) },
        click() { for (const fn of this.listeners.click ?? []) fn() },
      })
      const flattenNodes = (n: StubNode): StubNode[] => [n, ...n.children.flatMap(flattenNodes)]
      const textOf = (n: StubNode): string => flattenNodes(n).map((x) => x.textContent).join("")
      const prevDoc = (globalThis as { document?: unknown }).document
      ;(globalThis as { document?: unknown }).document = {
        createElement: (tag: string) => makeStub(tag),
        createTextNode: (text: string) => ({ ...makeStub("#TEXT"), textContent: text }),
      }
      try {
        const sections = (await import(new URL("../page/render-launch-sections.js", import.meta.url).href)) as {
          makeIdeFitChip: (state: Record<string, unknown>, ideId: string) => StubNode | undefined
          renderQuotapusSection: (state: Record<string, unknown>, ctrl: Record<string, unknown>) => StubNode
        }
        const applied: Array<{ ide: string; model?: string }> = []
        const composerState = {
          selectedTasks: [],
          composerOpen: true,
          target: "interactive",
          knownHosts: [],
          options: taskJson,
          optionsLoading: false,
          ide: "claude-code",
          model: "sonnet",
          useCustomModel: false,
          customModel: "",
          effort: "",
          mode: "default",
          extraInstructions: "",
          promptText: "",
          promptEdited: false,
          handoverResolution: "hand-back",
          handoverSummary: "",
          supervisorHost: "",
          supervisorAfter: "",
          supervisorNote: "",
          launching: false,
        }
        const claudeChip = sections.makeIdeFitChip(composerState, "claude-code")
        const opencodeChip = sections.makeIdeFitChip(composerState, "opencode")
        assert.ok(claudeChip && textOf(claudeChip).includes("Won't fit"))
        assert.equal(claudeChip.dataset.tone, "bad")
        assert.ok(opencodeChip && textOf(opencodeChip).includes("Fits task"))
        assert.equal(opencodeChip.dataset.tone, "good")

        const rendered = sections.renderQuotapusSection(composerState, {
          applyRecommendation: (ide: string, model?: string) => { applied.push({ ide, ...(model ? { model } : {}) }) },
          refreshOptions: async () => {},
        })
        const nodes = flattenNodes(rendered)
        const warnCard = nodes.find((n) => n.dataset.quotaFitWarning === "true")
        assert.ok(warnCard, "must render quota-fit warning card when selected IDE cannot finish")
        assert.equal(warnCard.dataset.tone, "bad")
        const altBtn = nodes.find((n) => n.dataset.fitAlternative === "minimax")
        assert.ok(altBtn, "must render clickable fitting alternative button")
        altBtn.click()
        assert.deepEqual(applied, [{ ide: "opencode", model: "minimax-coding-plan/MiniMax-M3.1" }])
      } finally {
        if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document
        else (globalThis as { document?: unknown }).document = prevDoc
      }
    } finally {
      await server.close()
    }
  })
})
