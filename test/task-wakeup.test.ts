import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildDeferredWakeupsSnapshot,
  buildTaskOverview,
  createContractPublisher,
  DEFERRED_WAKEUPS_NAMESPACE,
  handleRattorneyMcpRequest,
  isValidIsoCalendarDate,
  MemoryStore,
  publishDeferredWakeups,
  RequestContractEngine,
  resetWakeupHydrationCache,
  runCli,
  summarizeTask,
  validateTaskWakeUp,
  WorkEngine,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { captureStreams } from "./cli-capture.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

function makeStateDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-wakeup-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function runCliCaptured(argv: string[], store: MemoryStore): Promise<{ code: number; stdout: string; stderr: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") }
  } finally {
    capture.restore()
  }
}

function parseMarkedJson<T>(text: string): T {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  assert.notEqual(start, -1, `expected JSON object in output: ${text}`)
  assert.notEqual(end, -1, `expected closing brace in output: ${text}`)
  return JSON.parse(text.slice(start, end + 1)) as T
}

test("SRQ-RAT-196: date and wakeUp validation enforces calendar dates, cue shape, and non-empty conditions", () => {
  assert.equal(isValidIsoCalendarDate("2027-01-02"), true)
  assert.equal(isValidIsoCalendarDate("2028-02-29"), true)
  assert.equal(isValidIsoCalendarDate("2027-02-29"), false)
  assert.equal(isValidIsoCalendarDate("2026-02-30"), false)
  assert.equal(isValidIsoCalendarDate("2026-13-01"), false)
  assert.equal(isValidIsoCalendarDate("tomorrow"), false)
  assert.equal(isValidIsoCalendarDate(""), false)

  const okCombined = validateTaskWakeUp({
    after: " 2027-01-02 ",
    cue: {
      paths: [" 08_devOps_projects/rattorney/ ", "08_devOps_projects/rattorney/"],
      commands: ["rattorney request"],
      keywords: ["grouping", "grouping"],
      projects: ["rattorney"],
    },
    snoozedUntil: "2027-01-10",
  })
  assert.equal(okCombined.ok, true)
  if (okCombined.ok) {
    assert.deepEqual(okCombined.value, {
      after: "2027-01-02",
      cue: {
        paths: ["08_devOps_projects/rattorney/"],
        commands: ["rattorney request"],
        keywords: ["grouping"],
        projects: ["rattorney"],
      },
      snoozedUntil: "2027-01-10",
    })
  }

  for (const [bad, pattern] of [
    [{}, /needs at least "after"/],
    [{ snoozedUntil: "2027-01-10" }, /needs at least "after"/],
    [{ after: "2026-02-30" }, /valid YYYY-MM-DD/],
    [{ after: "2027-01-02", snoozedUntil: "not-a-date" }, /snoozedUntil must be a valid YYYY-MM-DD/],
    [{ cue: {} }, /at least one non-empty signal list/],
    [{ cue: { paths: [] } }, /non-empty array/],
    [{ cue: { keywords: ["   "] } }, /empty or non-string entry/],
    [{ cue: { nope: ["x"] } }, /does not allow field "nope"/],
    [{ after: "2027-01-02", extra: true }, /does not allow field "extra"/],
  ] as const) {
    const res = validateTaskWakeUp(bad)
    assert.equal(res.ok, false, JSON.stringify(bad))
    if (!res.ok) assert.match(res.detail, pattern)
  }
})

test("SRQ-RAT-196: WorkEngine enforces waiting status, supports create/update/clear/snooze, and exposes summaries", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)

  // Refused on default open status.
  const openRes = await work.createTask({
    title: "Cannot attach wakeUp to open task",
    project: "rattorney",
    wakeUp: { after: "2027-01-02" },
  })
  assert.equal(openRes.ok, false)
  assert.match(openRes.detail ?? "", /status "open".*backlog, blocked/)

  // Allowed on backlog and blocked.
  const backlogRes = await work.createTask({
    title: "Revisit request grouping",
    project: "rattorney",
    status: "backlog",
    body: "Review real-world grouping logs after 2027-01-02.",
    wakeUp: { after: "2027-01-02", cue: { keywords: ["grouping"] } },
  })
  assert.equal(backlogRes.ok, true, backlogRes.detail)
  const task = backlogRes.value!
  assert.deepEqual(task.wakeUp, { after: "2027-01-02", cue: { keywords: ["grouping"] } })
  assert.deepEqual(summarizeTask(task).wakeUp, task.wakeUp)
  const overview = buildTaskOverview([task])
  assert.deepEqual(overview.tasks[0]?.wakeUp, task.wakeUp)

  // Snooze and clear snooze.
  const snoozed = await work.snoozeTask({ taskId: task.id, until: "2027-01-15" })
  assert.equal(snoozed.ok, true, snoozed.detail)
  assert.equal(snoozed.value?.wakeUp?.snoozedUntil, "2027-01-15")

  const badSnooze = await work.snoozeTask({ taskId: task.id, until: "2027-02-30" })
  assert.equal(badSnooze.ok, false)
  assert.match(badSnooze.detail ?? "", /YYYY-MM-DD/)

  const unsnoozed = await work.snoozeTask({ taskId: task.id, clear: true })
  assert.equal(unsnoozed.ok, true, unsnoozed.detail)
  assert.equal(unsnoozed.value?.wakeUp?.snoozedUntil, undefined)
  assert.equal(unsnoozed.value?.wakeUp?.after, "2027-01-02")

  // Promoting to open keeps existing wakeUp without error; snoozing open task is refused.
  const promoted = await work.updateTask(task.id, { status: "open" })
  assert.equal(promoted.ok, true, promoted.detail)
  assert.equal(promoted.value?.status, "open")
  assert.equal(promoted.value?.wakeUp?.after, "2027-01-02")

  const snoozeOpen = await work.snoozeTask({ taskId: task.id, until: "2027-01-20" })
  assert.equal(snoozeOpen.ok, false)
  assert.match(snoozeOpen.detail ?? "", /status "open".*cannot be snoozed/)

  // Moving back to blocked while updating wakeUp in one call succeeds.
  const reDeferred = await work.updateTask(task.id, {
    status: "blocked",
    wakeUp: { cue: { projects: ["rattorney"] } },
  })
  assert.equal(reDeferred.ok, true, reDeferred.detail)
  assert.deepEqual(reDeferred.value?.wakeUp, { cue: { projects: ["rattorney"] } })

  // Clearing wakeUp via null succeeds; snoozing after clear is refused.
  const cleared = await work.updateTask(task.id, { wakeUp: null })
  assert.equal(cleared.ok, true, cleared.detail)
  assert.equal(cleared.value?.wakeUp, undefined)

  const snoozeWithoutTrigger = await work.snoozeTask({ taskId: task.id, until: "2027-01-20" })
  assert.equal(snoozeWithoutTrigger.ok, false)
  assert.match(snoozeWithoutTrigger.detail ?? "", /has no wake-up trigger/)
})

test("SRQ-RAT-196: CLI and MCP create, update, snooze, show --md, and clear wakeUp cleanly", async () => {
  const store = new MemoryStore()

  // CLI create with --wake-after and --wake-cue.
  const created = await runCliCaptured(
    [
      "task",
      "create",
      "--project",
      "simon-workbench",
      "--title",
      "Revisit compaction tuning",
      "--status",
      "backlog",
      "--wake-after",
      "2027-01-10",
      "--wake-cue",
      JSON.stringify({ keywords: ["compaction"], paths: ["02_configs/opencode/"] }),
    ],
    store,
  )
  assert.equal(created.code, 0, created.stderr)
  const createdJson = parseMarkedJson<{ id: string; shortId: string; wakeUp: Record<string, unknown> }>(created.stdout)
  assert.deepEqual(createdJson.wakeUp, {
    after: "2027-01-10",
    cue: { keywords: ["compaction"], paths: ["02_configs/opencode/"] },
  })

  // CLI update --wake-after preserves existing cue.
  const updated = await runCliCaptured(
    ["task", "update", createdJson.shortId, "--wake-after", "2027-01-20"],
    store,
  )
  assert.equal(updated.code, 0, updated.stderr)
  const updatedJson = parseMarkedJson<{ wakeUp: Record<string, unknown> }>(updated.stdout)
  assert.deepEqual(updatedJson.wakeUp, {
    after: "2027-01-20",
    cue: { keywords: ["compaction"], paths: ["02_configs/opencode/"] },
  })

  // CLI snooze + show --md renders Wake-up trigger section.
  const snoozed = await runCliCaptured(
    ["task", "snooze", createdJson.shortId, "--until", "2027-02-01"],
    store,
  )
  assert.equal(snoozed.code, 0, snoozed.stderr)
  const shown = await runCliCaptured(["task", "show", createdJson.shortId, "--md"], store)
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /## Wake-up trigger/)
  assert.match(shown.stdout, /- after: 2027-01-20/)
  assert.match(shown.stdout, /- cue keywords: compaction/)
  assert.match(shown.stdout, /- snoozed until: 2027-02-01/)

  // CLI snooze usage refusals.
  assert.equal((await runCliCaptured(["task", "snooze"], store)).code, 2)
  assert.equal((await runCliCaptured(["task", "snooze", createdJson.shortId], store)).code, 2)
  assert.equal(
    (await runCliCaptured(["task", "snooze", createdJson.shortId, "--until", "2027-02-01", "--clear"], store)).code,
    2,
  )

  // CLI clear snooze and clear wake-up.
  const unsnoozed = await runCliCaptured(["task", "snooze", createdJson.shortId, "--clear"], store)
  assert.equal(unsnoozed.code, 0, unsnoozed.stderr)
  assert.equal(parseMarkedJson<{ wakeUp?: { snoozedUntil?: string } }>(unsnoozed.stdout).wakeUp?.snoozedUntil, undefined)

  const cleared = await runCliCaptured(["task", "update", createdJson.shortId, "--clear-wake-up"], store)
  assert.equal(cleared.code, 0, cleared.stderr)
  assert.equal(parseMarkedJson<{ wakeUp?: unknown }>(cleared.stdout).wakeUp, undefined)

  // MCP create_task and update_task parity.
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mcp_wake",
  }
  const mcpCreate = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: {
          title: "MCP deferred task",
          project: "rattorney",
          status: "backlog",
          wakeUp: { after: "2027-01-05", cue: { commands: ["rattorney land"] } },
        },
      },
    },
    deps,
  )
  const mcpCreated = parseMarkedJson<{
    id: string
    wakeUp: Record<string, unknown>
  }>((mcpCreate?.result as { content: Array<{ text: string }> }).content[0]!.text)
  assert.deepEqual(mcpCreated.wakeUp, { after: "2027-01-05", cue: { commands: ["rattorney land"] } })

  const mcpUpdate = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "update_task",
        arguments: {
          id: mcpCreated.id,
          wakeUp: { after: "2027-01-05", cue: { commands: ["rattorney land"] }, snoozedUntil: "2027-01-12" },
        },
      },
    },
    deps,
  )
  const mcpUpdated = parseMarkedJson<{
    wakeUp: Record<string, unknown>
  }>((mcpUpdate?.result as { content: Array<{ text: string }> }).content[0]!.text)
  assert.equal(mcpUpdated.wakeUp.snoozedUntil, "2027-01-12")

  const mcpClear = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "update_task",
        arguments: { id: mcpCreated.id, wakeUp: null },
      },
    },
    deps,
  )
  const mcpCleared = parseMarkedJson<{
    wakeUp?: unknown
  }>((mcpClear?.result as { content: Array<{ text: string }> }).content[0]!.text)
  assert.equal(mcpCleared.wakeUp, undefined)
})

test("SRQ-RAT-197: publishes compact machine-wide deferred-wakeups on mutations, hydrates on contract publish, and fails open", async (t) => {
  const stateDir = makeStateDir(t)
  const service = await startFakeService(t, stateDir)
  const env = serviceEnv(stateDir)
  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })

  // Plain open task without wakeUp does not publish deferred-wakeups.
  const plain = await work.createTask({ title: "Plain task", project: "rattorney", body: "secret body" })
  assert.equal(plain.ok, true)
  assert.equal(service.publications.length, 0)

  // Creating a backlog task with wakeUp publishes compact machine-wide snapshot (no body/notes).
  const t1 = await work.createTask({
    title: "Later task",
    project: "rattorney",
    status: "backlog",
    body: "Detailed body must stay out of machine state.",
    wakeUp: { after: "2027-02-01" },
  })
  assert.equal(t1.ok, true)
  const t2 = await work.createTask({
    title: "Earlier task",
    project: "rizzstructions",
    status: "blocked",
    wakeUp: { after: "2027-01-02", cue: { keywords: ["wakeup"] } },
  })
  assert.equal(t2.ok, true)

  const latest = service.publications.at(-1)!
  assert.equal(latest.program, "rattorney")
  assert.equal((latest as { scope?: string }).scope, "machine")
  assert.equal(latest.namespace, DEFERRED_WAKEUPS_NAMESPACE)
  const tasks = latest.value.tasks as Array<Record<string, unknown>>
  assert.equal(tasks.length, 2)
  assert.equal(tasks[0]!.title, "Earlier task", "ordered by after date ascending")
  assert.equal(tasks[1]!.title, "Later task")
  assert.equal("body" in tasks[0]!, false)
  assert.equal("notes" in tasks[0]!, false)

  // Snoozing publishes updated snoozedUntil.
  await work.snoozeTask({ taskId: t2.value!.id, until: "2027-01-20" })
  const afterSnooze = service.publications.at(-1)!.value.tasks as Array<{ id: string; wakeUp: { snoozedUntil?: string } }>
  assert.equal(afterSnooze.find((entry) => entry.id === t2.value!.id)?.wakeUp.snoozedUntil, "2027-01-20")

  // Promoting t1 to open and closing t2 removes both from deferred-wakeups.
  await work.updateTask(t1.value!.id, { status: "open" })
  await work.closeTask({ taskId: t2.value!.id, resolution: "dropped" })
  const afterAllCleared = service.publications.at(-1)!.value.tasks as unknown[]
  assert.deepEqual(afterAllCleared, [])

  // Contract publisher opportunistically hydrates when waiting wakeUp tasks exist.
  await work.updateTask(t1.value!.id, { status: "backlog" })
  service.publications.splice(0)
  resetWakeupHydrationCache()
  const reqEngine = new RequestContractEngine(store)
  await reqEngine.recordPrompt({ session: "ses_hydrate", prompt: "hello" })
  const contractPub = createContractPublisher({ engine: reqEngine, store, env })
  await contractPub.publish("ses_hydrate")
  assert.equal(service.publications.length, 2)
  assert.equal(service.publications[0]!.namespace, "contract")
  assert.equal(service.publications[1]!.namespace, DEFERRED_WAKEUPS_NAMESPACE)
  assert.equal((service.publications[1]!.value.tasks as unknown[]).length, 1)

  // Snapshot builder unit check & fail-open when publication disabled or service unreachable.
  const snap = buildDeferredWakeupsSnapshot(await work.listTasks(), "2027-01-01T00:00:00.000Z")
  assert.equal(snap.publishedAt, "2027-01-01T00:00:00.000Z")
  assert.equal(snap.tasks.length, 1)

  assert.equal(await publishDeferredWakeups(store, { ...env, RATTORNEY_CONTRACT_PUBLISH: "off" }), false)
  const deadDir = makeStateDir(t)
  writeFileSync(join(deadDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:1", pid: 99999999 }))
  assert.equal(await publishDeferredWakeups(store, serviceEnv(deadDir)), false)
  const offlineWork = new WorkEngine(store, undefined, { env: { RIZZSTRUCTIONS_SERVICE_URL: "http://127.0.0.1:1" } })
  const createdOffline = await offlineWork.createTask({
    title: "Created while rizzstructions unreachable",
    project: "rattorney",
    status: "backlog",
    wakeUp: { after: "2027-03-01" },
  })
  assert.equal(createdOffline.ok, true, "unreachable rizzstructions never blocks task writes")
})
