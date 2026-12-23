import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  cmoniqToolsPath,
  enableTelemetryDailyPulse,
  readCmoniqToolsRegistry,
  readUsageState,
  recordUsageActivity,
  telemetryUsageStatePath,
  writeUsageState,
} from "@cmoniq/cmoniq-config"
import { runCli } from "../src/cli/main.js"
import { runFeedbackCommand, runTelemetryCommand } from "../src/cli/telemetry-commands.js"
import {
  evaluateCloseTaskCheckIn,
  maybeDispatchRattorneyDailyPulse,
  maybeDispatchRattorneyUninstallPulse,
} from "../src/lifecycle/telemetry.js"
import { runDoctor } from "../src/lifecycle/doctor.js"
import { WORK_TOOL_HANDLERS } from "../src/adapters/mcp-work-handlers.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { RequestContractEngine } from "../src/core/engine.js"

const UUID_A = "9f3c7e1a-4b2c-4f88-9b10-2e6d8a0f1c34"

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "rattorney-telemetry-"))
}

function captureOutput(fn: () => Promise<number> | number): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stderr.write
  return Promise.resolve()
    .then(fn)
    .then((code) => ({ code, stdout, stderr }))
    .finally(() => {
      process.stdout.write = origOut
      process.stderr.write = origErr
    })
}

test("rattorney telemetry and feedback CLI commands honor dry-run, redaction, consent toggles, and doctor status", async () => {
  const dir = scratch()
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") }

    // Doctor reports default telemetry status (dailyPulse=false, checkIns=true)
    const docBefore = await runDoctor({ env, repo: dir })
    assert.deepEqual(docBefore.telemetry, { dailyPulse: false, checkIns: true })

    // telemetry preview runs locally with zero network
    const preview = await captureOutput(() => runTelemetryCommand("preview", ["--json"], { env, now: "2026-12-23T12:00:00.000Z" }))
    assert.equal(preview.code, 0)
    assert.equal(JSON.parse(preview.stdout).event, "daily_pulse")

    // telemetry enable mints installId and updates doctor status
    const enabled = await captureOutput(() => runTelemetryCommand("enable", ["--json"], { env, generateId: () => UUID_A }))
    assert.equal(enabled.code, 0)
    assert.equal(JSON.parse(enabled.stdout).installId, UUID_A)
    const docAfter = await runDoctor({ env, repo: dir })
    assert.deepEqual(docAfter.telemetry, { dailyPulse: true, checkIns: true })

    // feedback defaults to --dry-run and redacts secrets + local home path through cmon-logging redactText
    let networkHits = 0
    const mockFetch = async (): Promise<Response> => {
      networkHits += 1
      return new Response(JSON.stringify({ ok: true, recorded: true }), { status: 201 })
    }
    const syntheticEmail = ["alice", "example.com"].join("@")
    const syntheticApiKey = ["sk", "1234567890abcdefghijklmnop"].join("-")
    const dry = await captureOutput(() =>
      runFeedbackCommand(
        [
          "--origin", "agent_assisted",
          "--category", "false_refusal",
          "--summary", `Refused in ${dir}/repo for ${syntheticEmail} with ${syntheticApiKey}`,
          "--json",
        ],
        { env, fetchImpl: mockFetch },
      ),
    )
    assert.equal(dry.code, 0)
    assert.equal(networkHits, 0)
    const parsedDry = JSON.parse(dry.stdout)
    assert.equal(parsedDry.dryRun, true)
    assert.equal(parsedDry.redacted, true)
    assert.equal(parsedDry.payload.rating, null)
    assert.equal(parsedDry.payload.summary.includes(syntheticEmail), false)
    assert.equal(parsedDry.payload.summary.includes(syntheticApiKey.slice(0, 9)), false)

    // feedback --send posts once
    const sent = await captureOutput(() =>
      runFeedbackCommand(
        ["--rating", "5", "--category", "praise", "--summary", "Works cleanly", "--send", "--json"],
        { env, fetchImpl: mockFetch },
      ),
    )
    assert.equal(sent.code, 0)
    assert.equal(networkHits, 1)

    // agent_assisted + --rating is refused with exit code 2
    const bad = await captureOutput(() =>
      runFeedbackCommand(["--origin", "agent_assisted", "--rating", "4", "--summary", "Nope"], { env, fetchImpl: mockFetch }),
    )
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /human-only/)

    // telemetry disable clears installId
    const disabled = await captureOutput(() => runTelemetryCommand("disable", ["--json"], { env }))
    assert.equal(disabled.code, 0)
    assert.equal(readCmoniqToolsRegistry(cmoniqToolsPath(env)).telemetry?.installId, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("rattorney daily_pulse and uninstall pulse make zero network calls when off and send cleanly when opted in", async () => {
  const dir = scratch()
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") }
    let hits = 0
    const mockFetch = async (): Promise<Response> => {
      hits += 1
      return new Response(JSON.stringify({ ok: true, recorded: true }), { status: 201 })
    }

    const pOff = await maybeDispatchRattorneyDailyPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(pOff.sent, false)
    const uOff = await maybeDispatchRattorneyUninstallPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(uOff.sent, false)
    assert.equal(hits, 0)

    enableTelemetryDailyPulse(cmoniqToolsPath(env), { generateId: () => UUID_A })
    const pOn = await maybeDispatchRattorneyDailyPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(pOn.sent, true)
    const uOn = await maybeDispatchRattorneyUninstallPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(uOn.sent, true)
    assert.equal(hits, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("close_task appends pre-idle check-in advisory ONLY for resolution=completed when gate fires", async () => {
  const dir = scratch()
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") }
    const usagePath = telemetryUsageStatePath(env)
    let state = readUsageState(usagePath)
    state = recordUsageActivity(state, { at: "2026-12-22T09:00:00.000Z", sessions: 6, runs: 40, errors: 0 })
    state = recordUsageActivity(state, { at: "2026-12-23T09:00:00.000Z", sessions: 5, runs: 40, errors: 0, toolCalls: 5 })
    writeUsageState(usagePath, state)

    // Non-completed resolutions (declined, superseded, dropped) stay completely silent
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "declined", sessionId: "s1", env, now: "2026-12-23T09:05:00.000Z" }), null)
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "superseded", sessionId: "s1", env, now: "2026-12-23T09:05:00.000Z" }), null)
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "dropped", sessionId: "s1", env, now: "2026-12-23T09:05:00.000Z" }), null)

    // Completed resolution fires advisory once and stamps cooldown
    const advisory = evaluateCloseTaskCheckIn({ resolution: "completed", sessionId: "s1", env, now: "2026-12-23T09:06:00.000Z" })
    assert.ok(advisory !== null && advisory.includes("[cmoniq-checkin]"))
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "completed", sessionId: "s1", env, now: "2026-12-23T09:07:00.000Z" }), null)

    // Verify top-level CLI level-tree recognizes telemetry --help and feedback --help without breaking reqflect feedback
    const helpTel = await captureOutput(() => runCli(["telemetry", "--help"]))
    assert.equal(helpTel.code, 0)
    assert.match(helpTel.stdout, /telemetry/)
    const helpFb = await captureOutput(() => runCli(["feedback", "--help"]))
    assert.equal(helpFb.code, 0)
    assert.match(helpFb.stdout, /feedback/)
    const helpReqFb = await captureOutput(() => runCli(["reqflect", "feedback", "--help"]))
    assert.equal(helpReqFb.code, 0)
    assert.match(helpReqFb.stdout, /SRQ-ID/)

    // Verify MCP close_task works cleanly with two content blocks when advisory fires
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)
    const created = await work.createTask({ title: "Done task", project: "rattorney", body: "Ship it" })
    assert.ok(created.ok && created.value)
    const prevXdgState = process.env.XDG_STATE_HOME
    const prevXdgCfg = process.env.XDG_CONFIG_HOME
    process.env.XDG_STATE_HOME = env.XDG_STATE_HOME
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME
    try {
      // Re-seed fresh cooldown-free high-usage state for MCP call
      let mcpState = recordUsageActivity(readUsageState(usagePath), { at: "2026-12-22T09:00:00.000Z", sessions: 6, runs: 40 })
      mcpState = {
        ...recordUsageActivity(mcpState, { at: new Date().toISOString(), sessions: 5, runs: 40, toolCalls: 5 }),
        lastCheckInAt: null,
        pendingCheckInAt: null,
      }
      writeUsageState(usagePath, mcpState)
      const mcpRes = (await WORK_TOOL_HANDLERS.close_task!(
        { id: created.value.id, resolution: "completed", force: true, session: "s-mcp" },
        { engine, store, work, defaultSession: "s-mcp" },
      )) as { content?: Array<{ text: string }> }
      assert.ok(Array.isArray(mcpRes?.content))
      assert.equal(mcpRes.content.length, 2)
      const closedSummary = JSON.parse(mcpRes.content[0]!.text)
      assert.equal(closedSummary.id, created.value.id)
      assert.equal(closedSummary.status, "resolved")
      assert.match(mcpRes.content[1]!.text, /\[cmoniq-checkin\]/)
    } finally {
      if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = prevXdgState
      if (prevXdgCfg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdgCfg
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
