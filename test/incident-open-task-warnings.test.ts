import assert from "node:assert/strict"
import test from "node:test"
import {
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type OpenRemediationTaskWarning,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

async function callMcp(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  assert.equal(res.error, undefined, res.error?.message)
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

test("WorkEngine warns when resolving an incident with open, ongoing, or blocked remediation tasks", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const openTask = (await engine.createTask({ title: "Open repair", project: "rattorney" })).value!
  const ongoingTask = (await engine.createTask({ title: "Ongoing repair", project: "rattorney" })).value!
  await engine.claimTask({ taskId: ongoingTask.id, sessionId: "ses_inc" })
  const blockedTask = (await engine.createTask({ title: "Blocked repair", project: "rattorney" })).value!
  await engine.updateTask(blockedTask.id, { status: "blocked" })
  const backlogTask = (
    await engine.createTask({ title: "Backlog follow-up", project: "rattorney", status: "backlog" })
  ).value!
  const doneTask = (await engine.createTask({ title: "Done repair", project: "rattorney" })).value!
  await engine.closeTask({ taskId: doneTask.id, resolution: "completed" })

  const incident = (
    await engine.createIncident({
      title: "Zombie task incident",
      project: "rattorney",
      remediationTaskIds: [
        openTask.id,
        ongoingTask.id,
        blockedTask.id,
        backlogTask.id,
        doneTask.id,
        "task:missing-id",
      ],
    })
  ).value!

  // Non-terminal update does not warn.
  const investigating = await engine.updateIncident(incident.id, { status: "investigating" })
  assert.equal(investigating.ok, true)
  assert.equal(investigating.warning, undefined)
  assert.equal(investigating.openRemediationTasks, undefined)

  // Resolving surfaces only open, ongoing, and blocked remediation tasks.
  const resolved = await engine.resolveIncident({
    incidentId: incident.id,
    rootCause: "fixed directly",
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.value?.status, "resolved")
  assert.equal(resolved.openRemediationTasks?.length, 3)

  const openShort = deriveShortTaskId(openTask.id)
  const ongoingShort = deriveShortTaskId(ongoingTask.id)
  const blockedShort = deriveShortTaskId(blockedTask.id)
  assert.deepEqual(
    resolved.openRemediationTasks?.map((item) => ({ shortId: item.shortId, status: item.status })),
    [
      { shortId: openShort, status: "open" },
      { shortId: ongoingShort, status: "ongoing" },
      { shortId: blockedShort, status: "blocked" },
    ],
  )
  assert.match(resolved.warning ?? "", new RegExp(openShort))
  assert.match(resolved.warning ?? "", new RegExp(ongoingShort))
  assert.match(resolved.warning ?? "", new RegExp(blockedShort))
  assert.match(resolved.warning ?? "", /\[open\]/)
  assert.match(resolved.warning ?? "", /\[ongoing\]/)
  assert.match(resolved.warning ?? "", /\[blocked\]/)
  assert.match(resolved.warning ?? "", new RegExp(`rattorney task close ${openShort}`))
  assert.match(resolved.warning ?? "", /close_task/)
})

test("CLI incident update warns on stdout JSON and stderr when resolving with open remediation tasks", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const openTask = (await engine.createTask({ title: "Verify CLI fix", project: "rattorney" })).value!
  const blockedTask = (await engine.createTask({ title: "Unblock pipeline", project: "rattorney" })).value!
  await engine.updateTask(blockedTask.id, { status: "blocked" })
  const incident = (
    await engine.createIncident({
      title: "CLI silent resolve",
      project: "rattorney",
      remediationTaskIds: [blockedTask.id],
    })
  ).value!

  // Combined --link-task and --status resolved surfaces both the existing and newly linked tasks.
  const run = await runCliCapture(
    ["incident", "update", incident.id, "--link-task", openTask.id, "--status", "resolved"],
    store,
  )
  assert.equal(run.code, 0, run.err)

  const parsed = parseMarkedJson(run.out) as {
    status: string
    openRemediationTasks?: OpenRemediationTaskWarning[]
    warning?: string
  }
  assert.equal(parsed.status, "resolved")
  assert.equal(parsed.openRemediationTasks?.length, 2)

  const blockedShort = deriveShortTaskId(blockedTask.id)
  const openShort = deriveShortTaskId(openTask.id)
  assert.deepEqual(
    parsed.openRemediationTasks?.map((item) => item.shortId),
    [blockedShort, openShort],
  )
  assert.match(parsed.warning ?? "", new RegExp(`rattorney task close ${blockedShort}`))
  assert.match(parsed.warning ?? "", new RegExp(`rattorney task close ${openShort}`))
  assert.match(run.err, /WARNING:/)
  assert.match(run.err, new RegExp(blockedShort))
  assert.match(run.err, new RegExp(openShort))
  assert.match(run.err, /close_task/)

  // Closing both tasks and resolving again emits no warning.
  await engine.closeTask({ taskId: openTask.id })
  await engine.closeTask({ taskId: blockedTask.id })
  const clean = await runCliCapture(
    ["incident", "update", incident.id, "--status", "resolved"],
    store,
  )
  assert.equal(clean.code, 0, clean.err)
  const cleanParsed = parseMarkedJson(clean.out) as Record<string, unknown>
  assert.equal(cleanParsed.openRemediationTasks, undefined)
  assert.equal(cleanParsed.warning, undefined)
  assert.equal(clean.err.includes("WARNING:"), false)
})

test("MCP update_incident warns with shortId, status, and close way-out when resolving with open linked tasks", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_inc_warn",
    warn: () => {},
  }

  const ongoingTask = (await work.createTask({ title: "Patch reqflect CLI", project: "reqflect" })).value!
  await work.claimTask({ taskId: ongoingTask.id, sessionId: "ses_other" })
  const shortId = deriveShortTaskId(ongoingTask.id)

  const opened = parseMarkedJson(
    await callMcp(deps, "report_incident", {
      title: "reqflect publish regression",
      project: "reqflect",
      severity: "high",
    }),
  ) as { id: string }

  // Updating to investigating with a short task id link does not warn.
  const invText = await callMcp(deps, "update_incident", {
    id: opened.id,
    status: "investigating",
    linkTask: shortId,
  })
  const invJson = parseMarkedJson(invText) as Record<string, unknown>
  assert.equal(invJson.openRemediationTasks, undefined)
  assert.equal(invJson.warning, undefined)

  // Resolving warns with structured openRemediationTasks and readable way-out text.
  const resText = await callMcp(deps, "update_incident", {
    id: opened.id,
    status: "resolved",
    rootCause: "fixed in 0.2.1",
  })
  const resJson = parseMarkedJson(resText) as {
    status: string
    openRemediationTasks?: OpenRemediationTaskWarning[]
    warning?: string
  }
  assert.equal(resJson.status, "resolved")
  assert.equal(resJson.openRemediationTasks?.length, 1)
  assert.equal(resJson.openRemediationTasks?.[0].shortId, shortId)
  assert.equal(resJson.openRemediationTasks?.[0].status, "ongoing")
  assert.equal(resJson.openRemediationTasks?.[0].wayOut, `rattorney task close ${shortId}`)
  assert.match(resJson.warning ?? "", new RegExp(shortId))
  assert.match(resJson.warning ?? "", /\[ongoing\]/)
  assert.match(resJson.warning ?? "", /Patch reqflect CLI/)
  assert.match(resJson.warning ?? "", new RegExp(`rattorney task close ${shortId}`))
  assert.match(resJson.warning ?? "", /close_task/)
})
