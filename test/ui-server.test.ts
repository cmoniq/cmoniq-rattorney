import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { runCli } from "../src/cli/main.js"
import { runUiCommand } from "../src/cli/ui-command.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import {
  buildTaskDetail,
  buildTaskOverview,
  type TaskDetailResponse,
  type TaskOverviewResponse,
} from "../src/ui/task-overview-model.js"
import { captureStreams } from "./cli-capture.js"

async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const cap = captureStreams()
  try {
    const code = await fn()
    return { code, stdout: cap.stdout.join(""), stderr: cap.stderr.join("") }
  } finally {
    cap.restore()
  }
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

async function seedSampleTasks() {
  const store = new MemoryStore()
  await store.init()
  const engine = new WorkEngine(store, undefined, {
    readCatalog: () => ({
      abilities: ["domain:general-development", "domain:requirements-engineering"],
      focusProfiles: {},
    }),
  })
  const now = new Date("2026-12-26T04:00:00.000Z")

  const pred = await engine.createTask({
    project: "rattorney",
    title: "Foundation task",
    status: "open",
    chain: "ui-rollout",
    verification: [{ check: "Build passes" }, { check: "Tests pass" }],
    body: "Set up shared API contract.",
    now,
  })
  assert.equal(pred.ok, true)
  const predTask = pred.value!

  const dependent = await engine.createTask({
    project: "rattorney",
    title: "Blocked follow-up task",
    status: "open",
    chain: "ui-rollout",
    blockedBy: [predTask.id],
    verification: [{ check: "Smoke check" }],
    body: "Depends on foundation task.",
    now: new Date(now.getTime() + 1000),
  })
  assert.equal(dependent.ok, true)
  const depTask = dependent.value!

  const claimed = await engine.createTask({
    project: "wotter",
    title: "In-flight claimed task",
    status: "open",
    verification: [{ check: "Healthz returns 200" }],
    body: "Actively leased by session.",
    now: new Date(now.getTime() + 2000),
  })
  assert.equal(claimed.ok, true)
  const claimedTask = claimed.value!
  const claimRes = await engine.claimTask({
    taskId: claimedTask.id,
    sessionId: "ses_demo",
    branch: "session/demo",
    worktree: "/tmp/wt-demo",
    leaseMs: 60 * 60 * 1000,
    now,
  })
  assert.equal(claimRes.ok, true)
  await engine.addTaskNote({
    taskId: claimedTask.id,
    kind: "handoff",
    text: "Waiting for verification run.",
    now,
  })

  const blocked = await engine.createTask({
    project: "reqcoon",
    title: "Blocked task with problem",
    status: "blocked",
    verification: [{ check: "Fix root cause" }],
    body: "Blocked on upstream dependency.",
    now: new Date(now.getTime() + 3000),
  })
  assert.equal(blocked.ok, true)
  const blockedTask = blocked.value!
  await engine.addTaskNote({
    taskId: blockedTask.id,
    kind: "problem",
    text: "Remote endpoint returned 502.",
    now,
  })

  const auditTask = await engine.createTask({
    project: "rattorney",
    title: "Audit SRQ-RAT-014",
    status: "open",
    chain: "audit-plans",
    taskFocus: [{ label: "Run audit", abilities: ["domain:requirements-engineering"] }],
    body: "Machine-generated audit plan.",
    now: new Date(now.getTime() + 4000),
  })
  assert.equal(auditTask.ok, true)

  return { store, engine, nowMs: now.getTime(), predTask, depTask, claimedTask, blockedTask, auditTask: auditTask.value! }
}

describe("rattorney read-only task overview UI", () => {
  it("computes overview counts, readiness, blockers, and default audit-plans omission", async () => {
    const { store, nowMs, predTask, depTask, claimedTask, auditTask } = await seedSampleTasks()
    const allTasks = (await store.listTasks()).map((doc) => doc.value)

    const defaultView = buildTaskOverview(allTasks, {}, nowMs)
    assert.equal(defaultView.readOnly, true)
    assert.equal(defaultView.includeAuditPlans, false)
    assert.equal(defaultView.counts.total, 4)
    assert.equal(defaultView.counts.auditPlansHidden, 1)
    assert.equal(defaultView.counts.auditPlansTotal, 1)
    assert.equal(defaultView.counts.ready, 1)
    assert.equal(defaultView.counts.claimed, 1)
    assert.equal(defaultView.counts.blocked, 1)
    assert.equal(defaultView.tasks.some((item) => item.id === auditTask.id), false)

    const predItem = defaultView.tasks.find((item) => item.id === predTask.id)
    const depItem = defaultView.tasks.find((item) => item.id === depTask.id)
    const claimedItem = defaultView.tasks.find((item) => item.id === claimedTask.id)
    assert.equal(predItem?.isReady, true)
    assert.equal(predItem?.blocksCount, 1)
    assert.equal(depItem?.isReady, false)
    assert.equal(depItem?.unresolvedBlockersCount, 1)
    assert.equal(claimedItem?.claimActive, true)
    assert.equal(claimedItem?.isReady, false)

    const withAudits = buildTaskOverview(allTasks, { includeAuditPlans: true }, nowMs)
    assert.equal(withAudits.counts.total, 5)
    assert.equal(withAudits.counts.auditPlansHidden, 0)
    assert.equal(withAudits.tasks.some((item) => item.id === auditTask.id), true)

    const detail = buildTaskDetail(depTask, allTasks, nowMs)
    assert.equal(detail.task.shortId, deriveShortTaskId(depTask.id))
    assert.equal(detail.task.predecessors.length, 1)
    assert.equal(detail.task.predecessors[0]?.id, predTask.id)
    assert.equal(detail.task.unresolvedBlockers.length, 1)
    assert.equal(detail.task.blocks.length, 0)
  })

  it("serves read-only HTML, /healthz, /api/tasks, /api/tasks/:id and rejects mutating methods with 405", async () => {
    const { store, nowMs, predTask, depTask, auditTask } = await seedSampleTasks()
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => nowMs,
    })

    try {
      assert.equal(server.host, "127.0.0.1")
      assert.ok(server.port > 0)

      // Health endpoint (GET and HEAD)
      const healthRes = await fetch(`${server.url}healthz`)
      assert.equal(healthRes.status, 200)
      assert.deepEqual(await healthRes.json(), { ok: true, service: "rattorney", readOnly: true })
      const healthHead = await fetch(`${server.url}healthz`, { method: "HEAD" })
      assert.equal(healthHead.status, 200)
      assert.equal(await healthHead.text(), "")

      // Root HTML and design-system stylesheets, strictly read-only
      const htmlRes = await fetch(server.url)
      assert.equal(htmlRes.status, 200)
      assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/)
      const html = await htmlRes.text()
      assert.ok(html.includes('href="tokens.css"'))
      assert.ok(html.includes('href="core.css"'))
      assert.ok(html.includes('href="components.css"'))
      assert.ok(html.includes('href="page.css"'))
      assert.ok(html.includes('src="main.js"'))
      assert.equal(/<form\b/i.test(html), false, "read-only UI must contain no form elements")

      for (const asset of ["tokens.css", "core.css", "components.css", "page.css", "main.js", "icon.svg"]) {
        const assetRes = await fetch(`${server.url}${asset}`)
        assert.equal(assetRes.status, 200, `expected 200 for ${asset}`)
      }
      for (const stylesheet of ["tokens.css", "core.css", "components.css"]) {
        const served = await (await fetch(`${server.url}${stylesheet}`)).text()
        const shipped = readFileSync(join(PACKAGE_ROOT, "design-system", stylesheet), "utf8")
        assert.equal(served === shipped, true, `${stylesheet} is not the stylesheet of the package`)
      }

      // Overview API default omission & filters
      const listRes = await fetch(`${server.url}api/tasks`)
      assert.equal(listRes.status, 200)
      const listPayload = (await listRes.json()) as TaskOverviewResponse
      assert.equal(listPayload.readOnly, true)
      assert.equal(listPayload.counts.total, 4)
      assert.equal(listPayload.counts.auditPlansHidden, 1)
      assert.equal(listPayload.tasks.some((item) => item.id === auditTask.id), false)

      const allRes = await fetch(`${server.url}api/tasks?includeAuditPlans=1`)
      const allPayload = (await allRes.json()) as TaskOverviewResponse
      assert.equal(allPayload.counts.total, 5)
      assert.equal(allPayload.tasks.some((item) => item.id === auditTask.id), true)

      const filteredRes = await fetch(`${server.url}api/tasks?project=rattorney&ready=1`)
      const filteredPayload = (await filteredRes.json()) as TaskOverviewResponse
      assert.equal(filteredPayload.totalMatching, 1)
      assert.equal(filteredPayload.tasks[0]?.id, predTask.id)

      const activeRes = await fetch(`${server.url}api/tasks?active=1`)
      const activePayload = (await activeRes.json()) as TaskOverviewResponse
      assert.equal(activePayload.counts.active, 4)
      assert.equal(activePayload.counts.terminal, 0)
      assert.equal(activePayload.totalMatching, 4)

      const badStatusRes = await fetch(`${server.url}api/tasks?status=not-a-status`)
      assert.equal(badStatusRes.status, 400)

      // Detail API by full ID and by short ID
      const byFullRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(depTask.id)}`)
      assert.equal(byFullRes.status, 200)
      const byFull = (await byFullRes.json()) as TaskDetailResponse
      assert.equal(byFull.task.id, depTask.id)
      assert.equal(byFull.task.predecessors[0]?.id, predTask.id)

      const shortId = deriveShortTaskId(predTask.id)
      const byShortRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(shortId)}`)
      assert.equal(byShortRes.status, 200)
      const byShort = (await byShortRes.json()) as TaskDetailResponse
      assert.equal(byShort.task.id, predTask.id)
      assert.equal(byShort.task.blocks[0]?.id, depTask.id)

      const missingRes = await fetch(`${server.url}api/tasks/t-000000`)
      assert.equal(missingRes.status, 404)

      // Path traversal and unknown route refusals
      for (const badPath of ["../package.json", "%2e%2e/package.json", "does-not-exist"]) {
        const res = await fetch(`${server.url}${badPath}`)
        assert.equal(res.status, 404, `expected 404 for ${badPath}`)
      }

      // Mutating methods rejected with 405 + Allow: GET, HEAD without mutating store
      const snapshotBefore = (await store.listTasks()).length
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        for (const path of ["", "healthz", "api/tasks", `api/tasks/${encodeURIComponent(predTask.id)}`]) {
          const res = await fetch(`${server.url}${path}`, { method })
          assert.equal(res.status, 405, `expected 405 for ${method} /${path}`)
          assert.equal(res.headers.get("allow"), "GET, HEAD")
        }
      }
      assert.equal((await store.listTasks()).length, snapshotBefore)
    } finally {
      await server.close()
    }
  })

  it("refuses non-loopback hosts and reports 503 cleanly when store fails", async () => {
    const store = new MemoryStore()
    await assert.rejects(
      () => startRattorneyUiServer({ store, host: "0.0.0.0", port: 0 }),
      /loopback addresses only/,
    )

    const failingStore = new MemoryStore()
    failingStore.listTasks = async () => {
      throw new Error("remote tunnel offline")
    }
    const server = await startRattorneyUiServer({ store: failingStore, host: "127.0.0.1", port: 0 })
    try {
      const health = await fetch(`${server.url}healthz`)
      assert.equal(health.status, 200)
      const api = await fetch(`${server.url}api/tasks`)
      assert.equal(api.status, 503)
      const body = (await api.json()) as { error: string; detail: string; recovery: string }
      assert.equal(body.error, "store_unavailable")
      assert.match(body.detail, /remote tunnel offline/)
      assert.match(body.recovery, /rattorney store health/)
    } finally {
      await server.close()
    }
  })

  it("wires `rattorney ui` CLI usage, flag validation, and clean lifecycle", async () => {
    const help = await captureOutput(() => runCli(["ui", "--help"]))
    assert.equal(help.code, 0)
    assert.match(help.stdout, /rattorney ui/)
    assert.match(help.stdout, /--port/)
    assert.match(help.stdout, /--no-open/)

    const badHost = await captureOutput(() => runCli(["ui", "--host", "0.0.0.0", "--no-open"]))
    assert.equal(badHost.code, 2)
    assert.match(badHost.stderr, /REFUSED:.*loopback/)

    const badPort = await captureOutput(() => runCli(["ui", "--port", "70000", "--no-open"]))
    assert.equal(badPort.code, 2)
    assert.match(badPort.stderr, /REFUSED:.*port/)

    const store = new MemoryStore()
    let openedUrl: string | undefined
    const run = await captureOutput(() =>
      runUiCommand(["--host", "127.0.0.1", "--port", "0", "--no-open"], {
        store,
        openBrowser: (url) => {
          openedUrl = url
        },
        waitForSignal: async () => {},
      }),
    )
    assert.equal(run.code, 0)
    assert.match(run.stdout, /task overview UI listening at http:\/\/127\.0\.0\.1:\d+\/ \(read-only\)/)
    assert.equal(openedUrl, undefined)
  })

  it("contains zero raw colour literals across rattorney UI source and page files (SRQ-HRN-109)", () => {
    const rawColourPattern = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/
    const dirs = [join(PACKAGE_ROOT, "src", "ui"), join(PACKAGE_ROOT, "page")]
    const files: string[] = [join(PACKAGE_ROOT, "src", "cli", "ui-command.ts")]
    for (const dir of dirs) {
      for (const name of readdirSync(dir)) {
        if (/\.(?:ts|css|html)$/.test(name)) files.push(join(dir, name))
      }
    }
    for (const file of files) {
      const text = readFileSync(file, "utf8")
      assert.equal(rawColourPattern.test(text), false, `raw colour literal found in ${file}`)
    }
  })
})
