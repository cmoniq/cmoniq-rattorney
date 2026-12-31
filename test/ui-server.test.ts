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
      assert.deepEqual(await healthRes.json(), {
        ok: true,
        service: "rattorney",
        readOnly: false,
        narrowActions: ["handoff", "request-close", "request-dismiss-stale", "verification", "conflict-resolve"],
      })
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
      assert.match(html, /<dialog class="lc-dialog" id="cockpits-palette"/)
      assert.match(html, /<h2 class="lc-info-dialog-title" id="cockpits-palette-title">Command palette<\/h2>/)
      assert.match(html, /<div class="lc-dialog-foot\b/)
      assert.match(html, /class="lc-info-trigger lc-pane-hide" id="info-open-btn"/)
      assert.match(html, /class="lc-modal-layer" id="info-modal-layer"/)
      assert.match(html, /class="lc-info-dialog" id="info-dialog"/)
      assert.equal(/<form\b/i.test(html), false, "read-only UI must contain no form elements")

      for (const asset of [
        "tokens.css",
        "core.css",
        "components.css",
        "page.css",
        "main.js",
        "palette-actions.js",
        "info-dialog.js",
        "info-flavors.js",
        "icon.svg",
        "brand-lockup-wotter-dark.svg",
        "brand-lockup-wotter-light.svg",
      ]) {
        const assetRes = await fetch(`${server.url}${asset}`)
        assert.equal(assetRes.status, 200, `expected 200 for ${asset}`)
      }
      const switcherJs = await (await fetch(`${server.url}cockpit-switcher.js`)).text()
      assert.match(switcherJs, /lc-brand-switcher-row-brand/)
      assert.match(switcherJs, /brand-lockup-/)
      assert.match(switcherJs, /collectPaletteActions/)
      const paletteActionsJs = await (await fetch(`${server.url}palette-actions.js`)).text()
      assert.match(paletteActionsJs, /Open UI guide/)

      // Rule 5 Flavor Registry integrity: no dangling children, no cycles, live DOM anchors, parent data-part parity
      const flavorsTs = readFileSync(join(PACKAGE_ROOT, "page", "info-flavors.ts"), "utf8")
      const anchorIds = [...flavorsTs.matchAll(/anchor:\s*"#([^"]+)"/g)].map((m) => m[1]!)
      assert.ok(anchorIds.length >= 5, "rattorney info-flavors.ts must declare >= 5 live anchors")
      for (const anchorId of anchorIds) {
        assert.ok(html.includes(`id="${anchorId}"`), `rattorney flavor anchor #${anchorId} must exist in index.html`)
      }
      for (const childId of [
        "rattorney.workspaces",
        "rattorney.summary",
        "rattorney.task-card",
        "rattorney.detail-drawer",
        "rattorney.sync-backend",
      ]) {
        assert.ok(flavorsTs.includes(`"data-part": "${childId}"`), `missing data-part="${childId}" in info-flavors.ts`)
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
      assert.equal(typeof listPayload.localHost, "string")
      assert.ok((listPayload.localHost ?? "").length > 0)
      assert.ok(Array.isArray(listPayload.hosts))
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

      // Mutating methods on non-handoff routes rejected with 405 + Allow: GET, HEAD without mutating store
      const snapshotBefore = (await store.listTasks()).length
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        for (const path of [
          "",
          "healthz",
          "api/tasks",
          `api/tasks/${encodeURIComponent(predTask.id)}`,
          `api/tasks/${encodeURIComponent(predTask.id)}/snooze`,
          "api/requests",
          "api/incidents",
          "api/memories",
        ]) {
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
    assert.match(run.stdout, /operations cockpit UI listening at http:\/\/127\.0\.0\.1:\d+\/ \(loopback; handoff actions\)/)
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

  it("renders a lean sticky top bar (<= 4 right controls), non-sticky workspace tabs, and deduplicated Tasks chrome (t-73035c)", async () => {
    const store = new MemoryStore()
    await store.init()
    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const html = await (await fetch(server.url)).text()
      const headerMatch = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)
      assert.ok(headerMatch, "expected a <header> top bar")
      const headerHtml = headerMatch[1]!

      // Workspace tabs live OUTSIDE the sticky top bar in a non-sticky lc-window-tabs nav with Overview selected first.
      assert.equal(headerHtml.includes('id="workspace-switcher"'), false, "workspace tabs must not sit inside sticky header")
      const navMatch = html.match(/<nav\b[^>]*id="workspace-switcher"[^>]*>([\s\S]*?)<\/nav>/)
      assert.ok(navMatch, "expected non-sticky <nav id=\"workspace-switcher\"> below header")
      assert.match(navMatch[0], /class="[^"]*\blc-window-tabs\b/)
      const wsButtons = [...navMatch[1]!.matchAll(/<button\b([^>]*)>/g)].map((m) => m[1]!)
      assert.equal(wsButtons.length, 6, "expected 6 workspace tabs (Overview, Tasks, Live, Delivery, Incidents, Memories)")
      assert.match(wsButtons[0]!, /data-workspace="overview"/, "Overview must be first default workspace tab")
      assert.match(wsButtons[0]!, /aria-selected="true"/, "Overview tab must default to aria-selected=true")
      assert.match(wsButtons[1]!, /data-workspace="tasks"/, "Tasks must be second workspace tab")
      assert.match(html, /id="overview-view"/, "expected #overview-view container")
      for (const attrs of wsButtons) {
        assert.match(attrs, /\blc-win-tab\b/, "workspace tabs must use canonical lc-win-tab")
      }

      // Top bar left zone hosts the brandmark cockpit switcher (disabled when 0 siblings live).
      const barLeftMatch = headerHtml.match(/<div class="bar-left">([\s\S]*?)<div class="bar-right">/)
      assert.ok(barLeftMatch, "expected .bar-left in top bar")
      assert.match(barLeftMatch[1]!, /class="lc-brand-switcher"/, "expected left lc-brand-switcher wrapper")
      assert.match(
        barLeftMatch[1]!,
        /class="lc-brand-switcher-trigger"[^>]*id="cockpits-menu-btn"[^>]*disabled/,
        "expected left brandmark trigger disabled by default",
      )
      assert.match(barLeftMatch[1]!, /class="lc-popover lc-brand-switcher-popover"[^>]*id="cockpits-popover"/, "expected left-aligned cockpits popover")

      // Top bar right zone holds <= 4 top-level triggers (Launch, Sync/Backend popover, Theme toggle) and no Cockpits button.
      const barRightMatch = headerHtml.match(/<div class="bar-right">([\s\S]*)$/)
      assert.ok(barRightMatch, "expected .bar-right in top bar")
      const barRight = barRightMatch[1]!
      assert.equal(barRight.includes('id="cockpits-menu-btn"'), false, "cockpits switcher must live in .bar-left, not .bar-right")
      assert.match(barRight, /id="sync-menu-btn"/, "expected unified Sync/Backend popover trigger")
      assert.match(barRight, /id="sync-popover"/, "expected Sync/Backend popover container")
      // Strip popover contents before counting top-level bar-right triggers
      const withoutPopovers = barRight.replace(/<div class="lc-popover\b[\s\S]*?<\/div>\s*<\/div>/g, "</div>")
      const topRightButtons = [...withoutPopovers.matchAll(/<button\b[^>]*>/g)]
      assert.ok(topRightButtons.length <= 4, `expected <= 4 top-bar right controls, got ${topRightButtons.length}`)

      // Backend status, live auto-refresh, and Refresh live inside #sync-popover.
      const syncPopoverMatch = barRight.match(/<div class="lc-popover[^"]*" id="sync-popover"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/)
      assert.ok(syncPopoverMatch, "expected #sync-popover markup")
      assert.match(syncPopoverMatch[1]!, /id="backend-btn"/)
      assert.match(syncPopoverMatch[1]!, /id="auto-refresh-btn"/)
      assert.match(syncPopoverMatch[1]!, /id="refresh-btn"/)

      // Deduplicated Tasks chrome: summary uses lc-summary-strip, and #tickets-view omits duplicate <h2>Tasks</h2> panel header.
      assert.match(html, /<section\b[^>]*id="summary"[^>]*class="[^"]*\blc-summary-strip\b|<section\b[^>]*class="[^"]*\blc-summary-strip\b[^"]*"[^>]*id="summary"/)
      const ticketsSectionMatch = html.match(/<section\b[^>]*id="tickets-view"[^>]*>([\s\S]*?)<\/section>/)
      assert.ok(ticketsSectionMatch, "expected #tickets-view section")
      assert.equal(/<h2>\s*Tasks\s*<\/h2>/.test(ticketsSectionMatch[1]!), false, "must not repeat Tasks heading header above ticket grid")
    } finally {
      await server.close()
    }
  })

  it("hides Quotapus on open drawers/mobile, links quotapus.css, folds raw ID/worktree into lc-disclosure, collapses 375px cards, and uses <code> in empty state (t-a13232)", async () => {
    const css = readFileSync(join(PACKAGE_ROOT, "page", "page.css"), "utf8")
    const html = readFileSync(join(PACKAGE_ROOT, "page", "index.html"), "utf8")
    assert.match(html, /<link rel="stylesheet" href="quotapus\.css">/, "index.html must link embedded quotapus.css project stylesheet")
    assert.match(html, /class="[^"]*\blc-quotapus-sidebar\b/, "Quotapus drawer must use canonical lc-quotapus-sidebar class")
    assert.match(css, /body\.has-detail-drawer[\s\S]*#quotapus-drawer[\s\S]*display:\s*none/, "Quotapus drawer must hide when detail drawer is open")
    assert.match(css, /body\.has-launch-composer[\s\S]*#quotapus-drawer[\s\S]*display:\s*none/, "Quotapus drawer must hide when launch composer is open")
    assert.match(css, /@media\s*\(max-width:\s*880px\)[\s\S]*#quotapus-btn[\s\S]*display:\s*none/, "Quotapus edge pull-tab must hide below 880px")
    assert.match(css, /\.drawer-head\s*\{[^}]*flex-wrap:\s*nowrap/, "Drawer head must keep close button pinned top-right without wrapping")
    assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*\.lc-card-ticket\s*\{[^}]*flex-direction:\s*column/, "375px task cards must collapse to single column")

    interface StubNode {
      tagName: string
      className: string
      textContent: string
      hidden: boolean
      open?: boolean
      dataset: Record<string, string>
      attributes: Record<string, string>
      style: Record<string, string>
      children: StubNode[]
      childElementCount: number
      appendChild(child: StubNode): StubNode
      replaceChildren(...nodes: StubNode[]): void
      setAttribute(name: string, value: string): void
      addEventListener(): void
    }
    const makeEl = (tagName: string): StubNode => ({
      tagName: tagName.toUpperCase(),
      className: "",
      textContent: "",
      hidden: false,
      dataset: {},
      attributes: {},
      style: {},
      children: [],
      get childElementCount() {
        return this.children.filter((c) => c.tagName !== "#TEXT").length
      },
      appendChild(child: StubNode) {
        this.children.push(child)
        return child
      },
      replaceChildren(...nodes: StubNode[]) {
        this.children = [...nodes]
      },
      setAttribute(name: string, value: string) {
        this.attributes[name] = value
      },
      addEventListener() {},
    })
    const flatten = (root: StubNode): StubNode[] => [root, ...root.children.flatMap(flatten)]
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string) => Object.assign(makeEl("#TEXT"), { textContent: text }),
    }

    try {
      const { renderTaskDetailDrawer } = (await import(
        new URL("../page/render-drawer.js", import.meta.url).href
      )) as {
        renderTaskDetailDrawer: (...args: unknown[]) => void
      }
      const { renderEmptyOverviewState } = (await import(
        new URL("../page/filter-bindings.js", import.meta.url).href
      )) as {
        renderEmptyOverviewState: (...args: unknown[]) => void
      }

      const badges = makeEl("div")
      const titleEl = makeEl("h2")
      const bodyEl = makeEl("div")
      const { store, nowMs, claimedTask } = await seedSampleTasks()
      const allTasks = (await store.listTasks()).map((d) => d.value)
      const latestClaimed = allTasks.find((t) => t.id === claimedTask.id)!
      const detail = buildTaskDetail(latestClaimed, allTasks, nowMs)
      renderTaskDetailDrawer(badges, titleEl, bodyEl, detail.task, () => {}, {})

      const disclosures = flatten(bodyEl).filter((n) => n.tagName === "DETAILS" && /\blc-disclosure\b/.test(n.className))
      assert.ok(disclosures.length >= 1, "expected collapsed lc-disclosure for technical metadata")
      for (const disc of disclosures) {
        assert.equal(disc.open, undefined, "drawer lc-disclosure blocks must be collapsed by default")
      }
      const technicalDisclosure = disclosures.find((d) =>
        flatten(d)
          .map((n) => n.textContent)
          .join(" ")
          .includes("Technical details"),
      )
      assert.ok(technicalDisclosure, "expected Technical details lc-disclosure")
      const disclosureText = flatten(technicalDisclosure).map((n) => n.textContent).join(" ")
      assert.ok(disclosureText.includes(detail.task.id), "Full ID must live inside collapsed lc-disclosure")
      assert.ok(disclosureText.includes("/tmp/wt-demo"), "Worktree path must live inside collapsed lc-disclosure")

      // Top-level Overview <dl> outside <details> must not expose raw Full ID or Worktree path directly.
      const topLevelDts: string[] = []
      const walkWithoutDetails = (node: StubNode): void => {
        if (node.tagName === "DETAILS") return
        if (node.tagName === "DT") topLevelDts.push(node.textContent)
        for (const c of node.children) walkWithoutDetails(c)
      }
      walkWithoutDetails(bodyEl)
      assert.equal(topLevelDts.includes("Full ID"), false, "Full ID must be folded out of Tier-2 Overview")
      assert.equal(topLevelDts.includes("Worktree"), false, "Worktree path must be folded out of Tier-2 Overview/Claim")

      // Empty state renders <code>rattorney task create</code> without literal backticks.
      const emptyDom = {
        emptyState: makeEl("section"),
        emptyTitle: makeEl("h2"),
        emptyDetail: makeEl("p"),
        emptyResetBtn: makeEl("button"),
        emptyShowAllBtn: makeEl("button"),
      }
      renderEmptyOverviewState(
        emptyDom,
        { activeOnly: true, statuses: new Set() },
        { total: 0, auditPlansHidden: 0, terminal: 0 },
      )
      const emptyCodes = flatten(emptyDom.emptyDetail).filter((n) => n.tagName === "CODE")
      assert.equal(emptyCodes.length, 1, "expected a <code> element in empty state")
      assert.equal(emptyCodes[0]!.textContent, "rattorney task create")
      const emptyFullText = flatten(emptyDom.emptyDetail).map((n) => n.textContent).join("")
      assert.equal(emptyFullText.includes("`"), false, "empty state must not render literal markdown backticks")
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
