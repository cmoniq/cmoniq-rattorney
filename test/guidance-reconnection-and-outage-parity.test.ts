import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  createContractPublisher,
  createSessionContractTool,
  MemoryStore,
  RemoteHttpStore,
  RequestContractEngine,
  runPreCommitHook,
  WorkEngine,
} from "../src/index.js"
import { pluginWarnFailOpen } from "../src/adapters/plugin-notice.js"
import { cloneScratchRepo } from "./git-worktree-template.js"
import {
  allocateClosedLoopbackUrl,
  createGuidanceEndpoint,
  PARITY_PROGRAM,
  runCliWithEnvironment,
  runWithEnvironment,
} from "./guidance-mode-fixture.js"
import { startLiveRizzstructionsHarness } from "./live-rizzstructions-fixture.js"
import {
  callInProcessMcpTool,
  cloneLandFixture,
  commitWorktreeFile,
  invokeClaimClient,
  PARITY_HTTP_TOKEN,
  parityGitEnv,
  removeLandFixture,
} from "./parity-client-fixture.js"

/**
 * §3 Guidance lifecycle (disconnect, unsupported hook, reconnection) and §3 exclusions
 * (store-outage asymmetry per SRQ-RAT-017 vs commit-gate fail-closed, hook-scope boundary) (`t-79e6c4`).
 */

test("§3 lifecycle — mid-session disconnect, unsupported/uncarried hook, and reconnection produce no duplicate reminder, stale replayed question, lost decision, or permission drift", async (t) => {
  const live = await startLiveRizzstructionsHarness()
  if (!live) {
    t.skip("rizzstructions dist not built; skipping live rizzstructions reconnection replay")
    return
  }
  t.after(() => live.cleanup())

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(store, work)
  const sessionId = "ses-reconnect-lifecycle"
  const staleQuestionText = "Use SQLite or Postgres for the audit archive?"

  const foreignTask = await work.createTask({ title: "Foreign leased task", project: "rattorney", status: "open" })
  assert.equal(foreignTask.ok, true)
  assert.equal((await work.claimTask({ taskId: foreignTask.value!.id, sessionId: "ses-other-owner" })).ok, true)

  const makePublisher = () =>
    createContractPublisher({
      engine,
      store,
      program: PARITY_PROGRAM,
      env: live.env,
      features: { requests: true, tasks: true },
      timeoutMs: 300,
    })

  const makeHookTool = (branch: "feat/parity" | "main") =>
    createSessionContractTool({
      engine,
      store,
      defaultCwd: "/repo",
      resolveFacts: () => ({
        repoRoot: "/repo",
        repoCommon: "/repo/.git",
        gitDir: branch === "main" ? "/repo/.git" : "/repo/.git/worktrees/feat",
        branch,
        isPrimaryCheckout: branch === "main",
      }),
      guardMode: () => "block",
      checkoutGuardMode: () => "off",
      publishContract: async (_ide, sid, input) => {
        await makePublisher().publish(sid, input)
      },
    })

  // 1. CONNECTED START: prompt -> single request-reading reminder (zero duplicates).
  await engine.recordPrompt({ session: sessionId, prompt: "Add audit archive and clarify database choice" })
  await makePublisher().publish(sessionId)

  const turn1 = await live.deliverEvent({ session: sessionId, eventId: "rec-ev-1" })
  assert.equal(turn1.deliveries.filter((d) => d.id === "request-reading").length, 1, "one request-reading reminder")

  const reading1 = await engine.recordReading({
    session: sessionId,
    requests: [
      { title: "Choose archive DB", "requested-action": "Confirm archive DB engine", "expected-result": "DB engine decided" },
      { title: "Format audit rows", "requested-action": "Add JSONL audit row formatter", "expected-result": "Formatter outputs valid JSONL" },
    ],
  })
  assert.equal(reading1.ok, true, reading1.message)
  const reqQuestionId = reading1.raisedIds![0]!
  const reqFormatterId = reading1.raisedIds![1]!

  assert.equal(
    (await engine.recordQuestion({ session: sessionId, requestId: reqQuestionId, questions: [staleQuestionText] })).ok,
    true,
  )
  await makePublisher().publish(sessionId)

  const turn2 = await live.deliverEvent({ session: sessionId, eventId: "rec-ev-2" })
  assert.equal(turn2.deliveries.some((d) => d.id === "request-reading"), false, "reading reminder withdrawn after reading")
  assert.equal(turn2.deliveries.filter((d) => d.id === "accountability-card").length, 1, "single accountability card")

  const connectedBlockedByQuestion = await makeHookTool("feat/parity").handle({
    kind: "tool.before",
    ide: PARITY_PROGRAM,
    sessionId,
    tool: "Edit",
    path: "/repo/src/audit.ts",
  })
  assert.equal(connectedBlockedByQuestion[0]?.kind, "refuse", "blocking question stops edits while connected")

  // 2. MID-SESSION DISCONNECT: shut down rizzstructions cleanly while work continues.
  await live.stop()

  await engine.recordPrompt({ session: sessionId, prompt: "Use SQLite for the audit archive." })
  const reading2 = await engine.recordReading({
    session: sessionId,
    decisions: [{ request: reqQuestionId, kind: "accepted" }],
    requests: [
      {
        title: "Wire SQLite archive",
        "requested-action": "Persist audit rows to local SQLite",
        "expected-result": "SQLite archive table stores rows",
      },
    ],
  })
  assert.equal(reading2.ok, true, reading2.message)
  const reqSqliteId = reading2.raisedIds![0]!

  const valFormatter = await callInProcessMcpTool(
    store,
    "validate_request",
    { session: sessionId, request: reqFormatterId, verdict: "completed", evidence: "JSONL formatter unit test passed" },
    { session: sessionId, env: live.env },
  )
  assert.equal(valFormatter.refused, false, `validation must succeed while disconnected: ${valFormatter.text}`)
  await assert.doesNotReject(() => makePublisher().publish(sessionId))

  // Zero permission drift while disconnected.
  assert.deepEqual(
    await makeHookTool("feat/parity").handle({
      kind: "tool.before",
      ide: PARITY_PROGRAM,
      sessionId,
      tool: "Edit",
      path: "/repo/src/sqlite-archive.ts",
    }),
    [],
    "worktree write allowed once blocking question resolved, even disconnected",
  )
  assert.equal(
    (
      await makeHookTool("main").handle({
        kind: "tool.before",
        ide: PARITY_PROGRAM,
        sessionId,
        tool: "Edit",
        path: "/repo/src/sqlite-archive.ts",
      })
    )[0]?.kind,
    "refuse",
    "main-branch guard does not drift while disconnected",
  )
  assert.equal(
    (await invokeClaimClient("mcp", store, { taskId: foreignTask.value!.id, sessionId }, live.env)).granted,
    false,
    "foreign task claim stays refused while disconnected",
  )

  // 3. RECONNECTION + UNSUPPORTED/UNCARRIED HOOK: restart service and republish current authoritative state.
  await live.restart()
  await makePublisher().publish(sessionId)

  const uncarriedTurn = await live.deliverEvent({
    session: sessionId,
    eventId: "rec-ev-3-uncarried",
    sayStatus: "uncarried",
  })
  assert.equal(uncarriedTurn.deliveries.filter((d) => d.id === "request-reading").length, 0, "no stale request-reading on reconnect")
  assert.equal(uncarriedTurn.deliveries.filter((d) => d.id === "accountability-card").length, 1, "no duplicate accountability card")
  assert.equal(uncarriedTurn.sayText.includes(staleQuestionText), false, "answered blocking question must never replay")

  const reconnectedTurn = await live.deliverEvent({
    session: sessionId,
    eventId: "rec-ev-4-confirmed",
    sayStatus: "emitted",
  })
  assert.equal(reconnectedTurn.deliveries.filter((d) => d.id === "request-reading").length, 0)
  assert.equal(reconnectedTurn.deliveries.filter((d) => d.id === "accountability-card").length, 1)
  assert.match(reconnectedTurn.sayText, /Persist audit rows to local SQLite/)
  assert.equal(reconnectedTurn.sayText.includes(staleQuestionText), false, "stale question must stay withdrawn")

  // Zero lost decision.
  const rec1Stored = await store.findMessageByRequestId(reqQuestionId)
  assert.equal(rec1Stored?.requests.find((r) => r.id === reqQuestionId)?.state, "accepted", "accepted decision preserved")
  assert.equal(
    rec1Stored?.requests.find((r) => r.id === reqFormatterId)?.validation?.evidence,
    "JSONL formatter unit test passed",
    "validation recorded during disconnect preserved",
  )

  // Zero permission drift after reconnection.
  assert.equal(
    (
      await makeHookTool("main").handle({
        kind: "tool.before",
        ide: PARITY_PROGRAM,
        sessionId,
        tool: "Edit",
        path: "/repo/src/sqlite-archive.ts",
      })
    )[0]?.kind,
    "refuse",
    "main-branch guard unchanged after reconnect",
  )
  assert.equal(
    (await invokeClaimClient("http-rest", store, { taskId: foreignTask.value!.id, sessionId }, live.env)).granted,
    false,
    "foreign claim refusal unchanged after reconnect",
  )

  // Finishing remaining work and republishing withdraws accountability-card completely.
  const valSqlite = await callInProcessMcpTool(
    store,
    "validate_request",
    { session: sessionId, request: reqSqliteId, verdict: "completed", evidence: "SQLite archive integration test green" },
    { session: sessionId, env: live.env },
  )
  assert.equal(valSqlite.refused, false, valSqlite.text)
  assert.match(valSqlite.text, /Closing state: no request blocks it/)
  await makePublisher().publish(sessionId)

  const afterAllClosed = await live.deliverEvent({ session: sessionId, eventId: "rec-ev-5-closed" })
  assert.equal(afterAllClosed.deliveries.some((d) => d.id === "accountability-card"), false, "obsolete card withdrawn")
  assert.equal(afterAllClosed.deliveries.some((d) => d.id === "request-reading"), false, "obsolete reading cue withdrawn")

  // 4. DISCONNECT WHILE UNREAD -> READ & COMPLETE OFFLINE -> RECONNECT: zero stale reminder replayed.
  const session2 = "ses-unread-then-complete-offline"
  await engine.recordPrompt({ session: session2, prompt: "Fix typo in README" })
  await makePublisher().publish(session2)
  assert.equal(
    (await live.deliverEvent({ session: session2, eventId: "s2-ev-1" })).deliveries.filter((d) => d.id === "request-reading").length,
    1,
  )

  await live.stop()
  const s2Read = await engine.recordReading({
    session: session2,
    requests: [{ title: "Fix README typo", "requested-action": "Fix typo", "expected-result": "Typo fixed" }],
  })
  assert.equal(s2Read.ok, true)
  await engine.recordValidation({
    session: session2,
    requestId: s2Read.raisedIds![0]!,
    verdict: "completed",
    evidence: "README diff reviewed",
  })

  await live.restart()
  await makePublisher().publish(session2)
  const s2AfterReconnect = await live.deliverEvent({ session: session2, eventId: "s2-ev-2" })
  assert.equal(s2AfterReconnect.deliveries.some((d) => d.id === "request-reading"), false, "stale unread reminder withdrawn")
  assert.equal(s2AfterReconnect.deliveries.some((d) => d.id === "accountability-card"), false, "completed work stays silent")
})

test("§3 exclusions — store-outage asymmetry (IDE write fail-open warning per SRQ-RAT-017 vs commit-gate fail-closed) and hook-scope boundary remain unchanged", async (t) => {
  const closedStoreUrl = await allocateClosedLoopbackUrl()

  for (const mode of ["absent", "connected"] as const) {
    const endpoint = await createGuidanceEndpoint(mode)
    t.after(() => endpoint.close())

    const unreachableStore = new RemoteHttpStore({
      url: closedStoreUrl,
      token: PARITY_HTTP_TOKEN,
      timeoutMs: 300,
    })
    const engine = new RequestContractEngine(unreachableStore)

    // 1. IDE write hook fails OPEN and emits fail-open warning callback across every supported IDE (SRQ-RAT-017).
    for (const ide of ["opencode", "claude-code", "antigravity"] as const) {
      const failOpenNotices: string[] = []
      const tool = createSessionContractTool({
        engine,
        store: unreachableStore,
        defaultCwd: "/repo",
        resolveFacts: () => ({
          repoRoot: "/repo",
          repoCommon: "/repo/.git",
          gitDir: "/repo/.git/worktrees/feat",
          branch: "feat/outage",
          isPrimaryCheckout: false,
        }),
        guardMode: () => "off",
        checkoutGuardMode: () => "off",
        onFailOpen: (where, err) => {
          failOpenNotices.push(pluginWarnFailOpen(where, err, () => {}))
        },
      })

      const actions = await runWithEnvironment(endpoint.env, () =>
        tool.handle({
          kind: "tool.before",
          ide,
          sessionId: `ses-outage-${ide}-${mode}`,
          tool: "Edit",
          path: "/repo/src/app.ts",
        }),
      )
      assert.equal(actions.some((action) => action.kind === "refuse"), false, `[${ide} / ${mode}] IDE write fails open`)
      const writeFailOpenNotices = failOpenNotices.filter((notice) => notice.includes("(execute.before, fail-open)"))
      assert.equal(writeFailOpenNotices.length, 1, `[${ide} / ${mode}] execute.before fail-open warning emitted`)
      assert.match(writeFailOpenNotices[0]!, /^\[rattorney\] WARNING \(execute\.before, fail-open\): /)
    }

    // 2. MCP request write fails OPEN without a JSON-RPC error, returning an explicit fail-open warning (SRQ-RAT-017).
    const mcpWarnings: string[] = []
    const mcpRes = await runWithEnvironment(endpoint.env, async () =>
      callInProcessMcpTool(
        unreachableStore,
        "read_request",
        { prompt: "Outage write check", session: `ses-mcp-outage-${mode}` },
        { session: `ses-mcp-outage-${mode}`, env: endpoint.env, warn: (message) => mcpWarnings.push(message) },
      ),
    )
    assert.equal(mcpRes.jsonRpcError, undefined, `[mcp / ${mode}] MCP request write must not throw a JSON-RPC error`)
    assert.match(mcpRes.text, /^\[rattorney\] WARNING \(read_request, fail-open\): /)
    assert.equal(mcpWarnings.length, 1)
    assert.match(mcpWarnings[0]!, /^\[rattorney\] WARNING \(read_request, fail-open\): /)

    // 3. Commit gate (`pre-commit`) fails CLOSED on the exact same unreachable store for an agent commit.
    const repo = cloneScratchRepo(mkdtempSync(join(tmpdir(), `rattorney-parity-outage-${mode}-`)))
    t.after(() => rmSync(repo, { recursive: true, force: true }))
    const env = parityGitEnv()
    writeFileSync(join(repo, "outage.txt"), "staged during store outage\n", "utf8")
    execFileSync("git", ["add", "--", "outage.txt"], { cwd: repo, env })

    const preCommit = await runWithEnvironment(endpoint.env, () =>
      runPreCommitHook(unreachableStore, engine, repo, { ...env, RATTORNEY_SESSION_ID: `ses-outage-commit-${mode}` }),
    )
    assert.equal(preCommit.exitCode, 1, `[pre-commit / ${mode}] commit gate must fail CLOSED during store outage`)
    assert.match(preCommit.stderr ?? "", /REFUSED|store|unreachable/i)

    // 4. Ledger check (`commit check-tree`) and `land --dry-run` with commitGate=true also fail CLOSED.
    const treeSha = execFileSync("git", ["write-tree"], { cwd: repo, env, encoding: "utf8" }).trim()
    const checkTree = await runCliWithEnvironment(
      ["commit", "check-tree", "--tree", treeSha],
      unreachableStore,
      endpoint.env,
    )
    assert.equal(checkTree.code, 2, `[commit check-tree / ${mode}] unreachable ledger must exit 2`)
    assert.match(`${checkTree.stderr}\n${checkTree.stdout}`, /REFUSED|ledger/i)

    const landFixture = cloneLandFixture()
    t.after(() => removeLandFixture(landFixture))
    execFileSync("git", ["config", "rattorney.commitGate", "true"], { cwd: landFixture.repo, env })
    execFileSync("git", ["config", "rattorney.commitFormat", "false"], { cwd: landFixture.repo, env })
    commitWorktreeFile(landFixture, "outage-land.txt", "needs ledger check\n")
    const landDryRun = await runCliWithEnvironment(
      ["land", "--dry-run", "--json"],
      unreachableStore,
      endpoint.env,
      landFixture.worktree,
    )
    assert.notEqual(landDryRun.code, 0, `[land / ${mode}] commit-gated land must fail CLOSED when ledger is unreachable`)
    const landPayload = JSON.parse(landDryRun.stdout) as { ok: boolean; problems: string[] }
    assert.equal(landPayload.ok, false)
    assert.match(landPayload.problems.join("\n"), /could not be read|unreachable|ECONNREFUSED|fetch failed/i)
  }

  // 5. §3 tool-use hook exclusion: hook gates enforce only where an IDE hook intercepts tool calls;
  //    a hook-free caller is not intercepted on file edit, while commit gate still enforces approval.
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const sessionId = "ses-hook-scope-exclusion"
  await engine.recordPrompt({ session: sessionId, prompt: "Edit file without reading" })

  const hookTool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/repo",
    resolveFacts: () => ({
      repoRoot: "/repo",
      repoCommon: "/repo/.git",
      gitDir: "/repo/.git/worktrees/feat",
      branch: "feat/scope",
      isPrimaryCheckout: false,
    }),
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })
  assert.equal(
    (await hookTool.handle({ kind: "tool.before", ide: "claude-code", sessionId, tool: "Edit", path: "/repo/src/direct.ts" }))[0]
      ?.kind,
    "refuse",
    "IDE hook intercepts and refuses unread write",
  )

  const bareRepo = cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-parity-hookfree-")))
  t.after(() => rmSync(bareRepo, { recursive: true, force: true }))
  const env = parityGitEnv()
  writeFileSync(join(bareRepo, "direct.txt"), "written on bare terminal\n", "utf8")
  execFileSync("git", ["add", "--", "direct.txt"], { cwd: bareRepo, env })
  const hookFreePreCommit = await runPreCommitHook(store, engine, bareRepo, {
    ...env,
    RATTORNEY_SESSION_ID: sessionId,
  })
  assert.equal(hookFreePreCommit.exitCode, 1, "bare terminal remains gated at pre-commit despite no tool-use hook")
  assert.match(hookFreePreCommit.stderr ?? "", /REFUSED/)
})
