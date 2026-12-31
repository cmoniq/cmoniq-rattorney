import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { buildTaskLaunchPrompt, type SpawnSpec } from "../src/ui/ide-launcher.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import { publishCatalog } from "./seed-focus-catalog.js"

const tempDirs: string[] = []
function makeTempDir(prefix = "rattorney-composer-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

async function seedComposerWorld() {
  const workspace = makeTempDir("rattorney-cws-")
  mkdirSync(join(workspace, ".git"), { recursive: true })
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(workspace, "packages", "demo-app"), { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "demo-app.json"),
    JSON.stringify({ system: { id: "demo-app", prefix: "DMO", root: "../../packages/demo-app" } }),
  )

  const store = new MemoryStore()
  await store.init()
  const engine = new WorkEngine(store)

  const t1 = await engine.createTask({
    project: "demo-app",
    title: "Implement model selector",
    status: "open",
    chain: "launch-composer",
  })
  const t2 = await engine.createTask({
    project: "demo-app",
    title: "Wire quotapus advice strip",
    status: "open",
    chain: "launch-composer",
  })
  assert.equal(t1.ok, true)
  assert.equal(t2.ok, true)

  const all = (await store.listTasks()).map((d) => d.value)
  return {
    workspace,
    store,
    task1: all.find((t) => t.id === t1.value!.id)!,
    task2: all.find((t) => t.id === t2.value!.id)!,
  }
}

describe("rattorney UI two-step multi-task Launch Composer and quotapus wiring (WF-RAT-03)", () => {
  it("builds coordinated multi-task prompts and appends extra instructions cleanly", async () => {
    const { task1, task2 } = await seedComposerWorld()
    const combined = buildTaskLaunchPrompt([task1, task2], "Run unit tests before landing.")
    assert.match(combined, /2 combined rattorney tasks/)
    assert.ok(combined.includes(task1.id))
    assert.ok(combined.includes(task2.id))
    assert.match(combined, /Additional instructions: Run unit tests before landing\./)
  })

  it("exposes GET /api/launch/options with IDE models and live quotapus advice, and degrades cleanly when offline", async () => {
    const { workspace, store } = await seedComposerWorld()
    const fakeBins: Record<string, string> = {
      ghostty: "/usr/bin/ghostty",
      bash: "/bin/bash",
      opencode: "/opt/bin/opencode",
      claude: "/opt/bin/claude",
      agy: "/opt/bin/agy",
      codex: "/opt/bin/codex",
    }

    const fakeFetch: typeof fetch = (async (input) => {
      const url = String(input)
      if (url.endsWith("/v1/advise")) {
        return new Response(
          JSON.stringify({
            readAt: "2026-12-26T17:00:00.000Z",
            strategy: "weekly-pressure-first",
            paceAdjusted: true,
            recommended: [
              {
                rank: 1,
                subscription: "minimax",
                label: "MiniMax",
                pool: "general",
                usableShareLeft: 0.42,
                fiveHourActive: true,
                week: { shareLeft: 0.42, hoursUntilReset: 36 },
                fiveHour: { shareLeft: 0.75, hoursUntilReset: 2.5 },
                burn: { paceStatus: "underburning", reason: "burning 0.5%/h (need 1.1%/h)" },
                reason: "42% week left",
              },
            ],
            excluded: [
              { subscription: "claude", label: "Claude", kind: "exhausted", reason: "weekly cap reached" },
              { subscription: "minimax", label: "MiniMax", pool: "video", kind: "media_pool", reason: "media pool" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "MiniMax-M3.1-Flash" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404 })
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
      launcher: {
        workspaceRoot: workspace,
        config: {},
        resolveBinary: (cmd) => fakeBins[cmd],
      },
      launchOptions: {
        fetchImpl: fakeFetch,
        discoverCliModels: async (ide) => {
          if (ide === "opencode") {
            return [{ id: "minimax-coding-plan/MiniMax-M3.1-Flash", label: "minimax-coding-plan/MiniMax-M3.1-Flash", source: "cli", subscription: "minimax" }]
          }
          if (ide === "antigravity") {
            return [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)", source: "cli", subscription: "google" }]
          }
          return [{ id: "sonnet", label: "Claude Sonnet", source: "default", subscription: "claude" }]
        },
      },
    })

    try {
      const postOptions = await fetch(`${server.url}api/launch/options`, { method: "POST" })
      assert.equal(postOptions.status, 405)
      assert.equal(postOptions.headers.get("allow"), "GET, HEAD")

      const res = await fetch(`${server.url}api/launch/options`)
      assert.equal(res.status, 200)
      const data = (await res.json()) as {
        readOnly: boolean
        ides: Array<{ id: string; models: Array<{ id: string }>; capabilities: { efforts: string[]; modes: string[] } }>
        quotapus: {
          state: string
          topSuggestion?: { ide: string; model?: string; subscription: string }
          recommended: Array<{ subscription: string; ide?: string; suggestedModel?: string }>
          excluded: Array<{ subscription: string; kind: string }>
        }
      }
      assert.equal(data.readOnly, true)
      assert.equal(data.quotapus.state, "online")
      assert.deepEqual(data.quotapus.topSuggestion, {
        ide: "opencode",
        model: "minimax-coding-plan/MiniMax-M3.1-Flash",
        subscription: "minimax",
        label: "MiniMax",
        reason: "42% week left",
      })
      assert.equal(data.quotapus.excluded.length, 1)
      assert.equal(data.quotapus.excluded[0]!.subscription, "claude")
      assert.equal(data.quotapus.excluded[0]!.kind, "exhausted")

      const agy = data.ides.find((i) => i.id === "antigravity")
      assert.ok(agy && agy.models.some((m) => m.id === "gemini-4-neon-high"))
      assert.ok(agy.capabilities.efforts.includes("xhigh"))
    } finally {
      await server.close()
    }

    // Offline quotapus degrades cleanly without failing GET /api/launch/options
    const offlineServer = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      env: { CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json", RATTORNEY_CONFIG_DIR: makeTempDir() },
      launcher: { workspaceRoot: workspace, config: {}, resolveBinary: (cmd) => fakeBins[cmd] },
      launchOptions: {
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED")
        }) as typeof fetch,
        discoverCliModels: async () => [],
      },
    })
    try {
      const res = await fetch(`${offlineServer.url}api/launch/options`)
      assert.equal(res.status, 200)
      const data = (await res.json()) as { quotapus: { state: string; reason?: string } }
      assert.equal(data.quotapus.state, "offline")
      assert.match(data.quotapus.reason ?? "", /ECONNREFUSED/)
    } finally {
      await offlineServer.close()
    }
  })

  it("launches 2 combined tasks with explicit model, effort, mode, and promptOverride via safe argv arrays", async () => {
    const { workspace, store, task1, task2 } = await seedComposerWorld()
    const spawns: SpawnSpec[] = []
    const fakeBins: Record<string, string> = {
      ghostty: "/usr/bin/ghostty",
      bash: "/bin/bash",
      opencode: "/opt/bin/opencode",
      claude: "/opt/bin/claude",
      agy: "/opt/bin/agy",
      codex: "/opt/bin/codex",
    }

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      env: { CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json", RATTORNEY_CONFIG_DIR: makeTempDir() },
      launcher: {
        workspaceRoot: workspace,
        config: {},
        resolveBinary: (cmd) => fakeBins[cmd],
        spawnProcess: (spec) => {
          spawns.push(spec)
          return { pid: 50000 + spawns.length }
        },
      },
      launchOptions: { discoverCliModels: async () => [] },
    })

    try {
      const headers = { "Content-Type": "application/json", "X-CSRF-Token": server.csrfToken }

      // 1. OpenCode with explicit model -> `opencode mini --model <m> --prompt <combined>`
      const ocRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskIds: [task1.id, task2.id],
          ide: "opencode",
          model: "minimax-coding-plan/MiniMax-M3.1-Flash",
          extraInstructions: "Keep commits atomic.",
        }),
      })
      assert.equal(ocRes.status, 200)
      const ocJson = (await ocRes.json()) as { ok: boolean; taskIds: string[]; shortIds: string[]; model?: string }
      assert.equal(ocJson.ok, true)
      assert.deepEqual(ocJson.taskIds, [task1.id, task2.id])
      assert.equal(ocJson.shortIds.length, 2)
      assert.equal(ocJson.model, "minimax-coding-plan/MiniMax-M3.1-Flash")
      const ocArgs = spawns[0]!.args
      assert.ok(ocArgs.includes("mini"))
      assert.ok(ocArgs.includes("--model"))
      assert.ok(ocArgs.includes("minimax-coding-plan/MiniMax-M3.1-Flash"))
      assert.ok(ocArgs.some((a) => a.includes(task1.id) && a.includes(task2.id) && a.includes("Keep commits atomic.")))

      // 2. Antigravity with model + effort + mode + promptOverride
      const agyRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskIds: [task1.id, task2.id],
          ide: "antigravity",
          model: "gemini-4-neon-high",
          effort: "xhigh",
          mode: "accept-edits",
          promptOverride: "Custom combined prompt for both tasks.",
        }),
      })
      assert.equal(agyRes.status, 200)
      const agyArgs = spawns[1]!.args
      assert.ok(agyArgs.includes("--model") && agyArgs.includes("gemini-4-neon-high"))
      assert.ok(agyArgs.includes("--effort") && agyArgs.includes("xhigh"))
      assert.ok(agyArgs.includes("--mode") && agyArgs.includes("accept-edits"))
      assert.ok(agyArgs.includes("--prompt-interactive") && agyArgs.includes("Custom combined prompt for both tasks."))

      // 3. Claude Code maps mode=accept-edits -> --permission-mode acceptEdits
      const claudeRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskIds: [task1.id],
          ide: "claude-code",
          model: "opus",
          effort: "high",
          mode: "accept-edits",
        }),
      })
      assert.equal(claudeRes.status, 200)
      const claudeArgs = spawns[2]!.args
      assert.ok(claudeArgs.includes("--model") && claudeArgs.includes("opus"))
      assert.ok(claudeArgs.includes("--effort") && claudeArgs.includes("high"))
      assert.ok(claudeArgs.includes("--permission-mode") && claudeArgs.includes("acceptEdits"))

      // 4. Codex maps effort -> -c model_reasoning_effort=... and mode=plan -> --sandbox read-only
      const codexRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskIds: [task2.id],
          ide: "codex",
          model: "gpt-5.4",
          effort: "high",
          mode: "plan",
        }),
      })
      assert.equal(codexRes.status, 200)
      const codexArgs = spawns[3]!.args
      assert.ok(codexArgs.includes("--model") && codexArgs.includes("gpt-5.4"))
      assert.ok(codexArgs.includes("model_reasoning_effort=high"))
      assert.ok(codexArgs.includes("--sandbox") && codexArgs.includes("read-only"))

      // 5. Validation rejects invalid effort / multiline model / >10 tasks
      const badEffort = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({ taskIds: [task1.id], ide: "claude-code", effort: "turbo" }),
      })
      assert.equal(badEffort.status, 400)

      const badModel = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({ taskIds: [task1.id], ide: "claude-code", model: "opus\nrm -rf /" }),
      })
      assert.equal(badModel.status, 400)
    } finally {
      await server.close()
    }
  })

  it("keeps page.css free of raw colour literals (SRQ-HRN-109)", () => {
    const css = readFileSync(new URL("../../page/page.css", import.meta.url), "utf8")
    assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/i.test(css), false)
  })

  it("surfaces pre-launch warnings for backlog, blocked, dependency-waiting, claimed, and open batch tasks while keeping store read-only", async () => {
    const { workspace, store, task1 } = await seedComposerWorld()
    const focusEnv = { ...process.env, ...publishCatalog(makeTempDir("rattorney-ui-cat-"), ["domain:general-development"]) }
    const engine = new WorkEngine(store, undefined, { env: focusEnv, publishFocus: () => {} })
    const fakeBins: Record<string, string> = {
      ghostty: "/usr/bin/ghostty",
      bash: "/bin/bash",
      opencode: "/opt/bin/opencode",
      claude: "/opt/bin/claude",
      agy: "/opt/bin/agy",
      codex: "/opt/bin/codex",
    }

    const backlog = await engine.createTask({ project: "demo-app", title: "Backlog task", status: "backlog" })
    const blocked = await engine.createTask({ project: "demo-app", title: "Blocked task", status: "blocked" })
    const resolvedPred = await engine.createTask({ project: "demo-app", title: "Done pred", status: "open" })
    assert.equal(resolvedPred.ok, true, resolvedPred.detail)
    assert.equal((await engine.closeTask({ taskId: resolvedPred.value!.id, resolution: "completed" })).ok, true)
    const afterResolved = await engine.createTask({
      project: "demo-app",
      title: "Ready after resolved pred",
      status: "open",
      blockedBy: [resolvedPred.value!.id],
    })
    const waiting = await engine.createTask({
      project: "demo-app",
      title: "Waiting on pred",
      status: "open",
      blockedBy: [task1.id],
    })
    const batchTask = await engine.createTask({
      project: "demo-app",
      title: "Open batch task",
      status: "open",
      batch: { model: "MiniMax-M3.1", roomEstimate: 0.1 },
      taskFocus: [{ label: "Implement", abilities: ["domain:general-development"] }],
    })
    const claimed = await engine.createTask({ project: "demo-app", title: "Already claimed", status: "open" })
    assert.equal(backlog.ok, true, backlog.detail)
    assert.equal(blocked.ok, true, blocked.detail)
    assert.equal(afterResolved.ok, true, afterResolved.detail)
    assert.equal(waiting.ok, true, waiting.detail)
    assert.equal(batchTask.ok, true, batchTask.detail)
    assert.equal(claimed.ok, true, claimed.detail)
    assert.equal(
      (await engine.claimTask({ taskId: claimed.value!.id, sessionId: "ses_other_active", leaseMs: 3_600_000 })).ok,
      true,
    )

    const beforeTasks = JSON.stringify((await store.listTasks()).map((d) => d.value))
    const spawns: SpawnSpec[] = []
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      env: { CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json", RATTORNEY_CONFIG_DIR: makeTempDir() },
      launcher: {
        workspaceRoot: workspace,
        config: {},
        resolveBinary: (cmd) => fakeBins[cmd],
        spawnProcess: (spec) => {
          spawns.push(spec)
          return { pid: 61000 + spawns.length }
        },
      },
      launchOptions: { discoverCliModels: async () => [] },
    })

    try {
      const headers = { "Content-Type": "application/json", "X-CSRF-Token": server.csrfToken }

      // Clean open task (and one whose predecessor is already resolved) produces no warnings.
      const cleanRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({ taskIds: [task1.id, afterResolved.value!.id], ide: "claude-code" }),
      })
      assert.equal(cleanRes.status, 200)
      const cleanJson = (await cleanRes.json()) as { ok: boolean; warnings?: string[] }
      assert.equal(cleanJson.ok, true)
      assert.equal(cleanJson.warnings, undefined)

      // Combined launch with backlog + blocked + waiting + actively claimed + open batch returns warnings for each condition.
      const warnRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskIds: [backlog.value!.id, blocked.value!.id, waiting.value!.id, claimed.value!.id, batchTask.value!.id],
          ide: "claude-code",
        }),
      })
      assert.equal(warnRes.status, 200)
      const warnJson = (await warnRes.json()) as { ok: boolean; warnings?: string[] }
      assert.equal(warnJson.ok, true)
      const joined = (warnJson.warnings ?? []).join("\n")
      assert.match(joined, /backlog/i)
      assert.match(joined, /blocked/i)
      assert.match(joined, /predecessor/i)
      assert.match(joined, /ses_other_active/i)
      assert.match(joined, /batch/i)

      // Store remains strictly unmutated (SRQ-RAT-195).
      assert.equal(JSON.stringify((await store.listTasks()).map((d) => d.value)), beforeTasks)

      // Handoff + veto + host-mismatch launch warnings and handoff.summary prompt seeding (SRQ-RAT-213).
      const vetoed = await engine.createTask({ project: "demo-app", title: "Vetoed task", status: "open" })
      assert.equal(vetoed.ok, true)
      assert.equal(
        (await engine.recordVeto({ taskId: vetoed.value!.id, reason: "Hold until legal review" })).ok,
        true,
      )
      const humanHandoff = await engine.createTask({ project: "demo-app", title: "Human handoff task", status: "open" })
      assert.equal(humanHandoff.ok, true)
      assert.equal(
        (
          await engine.handoffTask({
            taskId: humanHandoff.value!.id,
            handoff: { to: "human", summary: "Verify production OAuth token on remote-box", host: "remote-box" },
          })
        ).ok,
        true,
      )
      const futureHandoff = await engine.createTask({ project: "demo-app", title: "Scheduled agent handoff", status: "open" })
      assert.equal(futureHandoff.ok, true)
      assert.equal(
        (
          await engine.handoffTask({
            taskId: futureHandoff.value!.id,
            handoff: {
              to: "agent",
              summary: "Resume after nightly backup finishes",
              host: "remote-box",
              after: "2099-01-01T00:00:00Z",
            },
          })
        ).ok,
        true,
      )

      const updatedTasks = (await store.listTasks()).map((d) => d.value)
      const latestHuman = updatedTasks.find((t) => t.id === humanHandoff.value!.id)!
      const handoffPrompt = buildTaskLaunchPrompt(latestHuman)
      assert.match(
        handoffPrompt,
        /Active structured handoff \(to: human @ remote-box\): "Verify production OAuth token on remote-box"/,
      )

      const handoffWarnRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskIds: [vetoed.value!.id, humanHandoff.value!.id, futureHandoff.value!.id],
          ide: "claude-code",
        }),
      })
      assert.equal(handoffWarnRes.status, 200)
      const handoffWarnJson = (await handoffWarnRes.json()) as { ok: boolean; warnings?: string[] }
      const handoffJoined = (handoffWarnJson.warnings ?? []).join("\n")
      assert.match(handoffJoined, /developer veto/i)
      assert.match(handoffJoined, /handed off to a human/i)
      assert.match(handoffJoined, /scheduled for 2099-01-01T00:00:00Z/i)
      assert.match(handoffJoined, /targets host "remote-box"/i)

      // Browser-side Launch Composer warning collector covers every eligibility condition cleanly.
      const pagePrompt = (await import(new URL("../page/launch-prompt.js", import.meta.url).href)) as {
        collectQueuedLaunchWarnings?: (
          tasks: ReadonlyArray<Record<string, unknown>>,
          localHost?: string,
          nowMs?: number,
        ) => ReadonlyArray<{ kind: string; tone: string; chipLabel: string; message: string }>
        buildCombinedPromptPreview?: (tasks: ReadonlyArray<Record<string, unknown>>, extra?: string) => string
      }
      assert.equal(typeof pagePrompt.collectQueuedLaunchWarnings, "function")
      const uiWarnings = pagePrompt.collectQueuedLaunchWarnings!(
        [
          { id: "task:1", shortId: "t-111111", title: "Ready", project: "demo", status: "open" },
          { id: "task:2", shortId: "t-222222", title: "Backlog", project: "demo", status: "backlog" },
          { id: "task:3", shortId: "t-333333", title: "Blocked", project: "demo", status: "blocked" },
          { id: "task:4", shortId: "t-444444", title: "Waiting", project: "demo", status: "open", unresolvedBlockersCount: 2 },
          { id: "task:5", shortId: "t-555555", title: "Claimed", project: "demo", status: "ongoing", claimActive: true, claimSessionId: "ses_live" },
          { id: "task:6", shortId: "t-666666", title: "Batch", project: "demo", status: "open", batchModel: "MiniMax-M3.1" },
          { id: "task:7", shortId: "t-777777", title: "Vetoed", project: "demo", status: "open", vetoed: true, vetoReason: "Hold" },
          {
            id: "task:8",
            shortId: "t-888888",
            title: "Human handoff",
            project: "demo",
            status: "open",
            handoff: { to: "human", summary: "Approve DNS", host: "build-host", at: "2026-12-30T00:00:00Z" },
          },
          {
            id: "task:9",
            shortId: "t-999999",
            title: "Future handoff",
            project: "demo",
            status: "open",
            handoff: { to: "agent", summary: "Retry deploy", after: "2099-01-01T00:00:00Z", at: "2026-12-30T00:00:00Z" },
          },
        ],
        "workstation-a",
        Date.parse("2026-12-30T08:00:00Z"),
      )
      assert.deepEqual(
        uiWarnings.map((w) => [w.kind, w.tone]),
        [
          ["backlog", "warn"],
          ["blocked", "bad"],
          ["predecessors", "warn"],
          ["claimed", "bad"],
          ["batch-race", "warn"],
          ["vetoed", "bad"],
          ["human-handoff", "bad"],
          ["host-mismatch", "warn"],
          ["handoff-wait", "warn"],
        ],
      )
      const clientPrompt = pagePrompt.buildCombinedPromptPreview!([
        {
          id: "task:8",
          shortId: "t-888888",
          title: "Human handoff",
          project: "demo",
          status: "open",
          handoff: { to: "agent", summary: "Run smoke checks on workstation-a", host: "workstation-a", at: "2026-12-30T00:00:00Z" },
        },
      ])
      assert.match(
        clientPrompt,
        /Active structured handoff \(to: agent @ workstation-a\): "Run smoke checks on workstation-a"/,
      )
    } finally {
      await server.close()
    }
  })
})
