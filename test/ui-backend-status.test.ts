import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { MemoryStore } from "../src/store/memory.js"
import { SplitStore } from "../src/store/split-store.js"
import { SqliteStore } from "../src/store/sqlite/sqlite-store.js"
import type { Store, StoreHealth } from "../src/store/types.js"
import { inspectBackendTopology, sanitizeEndpoint, type BackendTopologyStatus } from "../src/ui/backend-status.js"
import { inspectLauncher } from "../src/ui/ide-launcher.js"
import { readUiLaunchConfig } from "../src/ui/launch-cwd.js"
import { startRattorneyUiServer } from "../src/ui/server.js"

const tempDirs: string[] = []
function makeTempDir(prefix = "rattorney-backend-ui-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeStubSharedStore(endpoint: string, healthResponse: StoreHealth): Store {
  const base = new MemoryStore()
  return Object.assign(base, {
    endpoint,
    async health(): Promise<StoreHealth> {
      return healthResponse
    },
  })
}

describe("rattorney UI backend topology & live status indicator (WF-RAT-04)", () => {
  it("strips credentials, query strings, and fragments from URL endpoints while preserving paths", () => {
    const withAuth = ["http://", "u", ":", "p", "@", "db.example.test:5984/rattorney/?k=1#frag"].join("")
    assert.equal(sanitizeEndpoint(withAuth), "http://db.example.test:5984/rattorney")
    assert.equal(sanitizeEndpoint("https://board.example.test:4170/"), "https://board.example.test:4170")
    assert.equal(sanitizeEndpoint("/var/lib/rattorney/rattorney.db"), "/var/lib/rattorney/rattorney.db")
    assert.equal(sanitizeEndpoint("   "), undefined)
  })

  it("reports SplitStore with Local SQLite + Remote Server + Offline Cache states accurately", async () => {
    const cfgDir = makeTempDir("rattorney-cfg-")
    const dbPath = join(cfgDir, "local.db")
    const cacheDir = join(cfgDir, "cache")
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        store: {
          backend: "remote",
          remote_url: "http://10.0.0.1:4170",
          offline_cache: true,
          timeout_ms: 4000,
        },
      }),
    )
    const env = { RATTORNEY_CONFIG_DIR: cfgDir }

    // 1. Healthy split mode with offline cache on standby
    const healthyShared = makeStubSharedStore("http://10.0.0.1:4170", {
      ok: true,
      backend: "remote-cache",
      endpoint: "http://couchdb:5984",
      detail: "couchdb 3.5.3 (dbs ready)",
      offline: {
        enabled: true,
        degraded: false,
        cacheDir,
        snapshotAgeSeconds: 120,
        pendingWrites: 0,
        parkedConflicts: 0,
      },
    })
    const splitHealthy = new SplitStore({
      local: new SqliteStore({ path: dbPath }),
      localEndpoint: dbPath,
      shared: healthyShared,
    })

    const healthyStatus = await inspectBackendTopology(splitHealthy, { env })
    assert.equal(healthyStatus.mode, "split")
    assert.equal(healthyStatus.state, "healthy")
    assert.equal(healthyStatus.badgeLabel, "Split · SQLite + Remote")
    assert.equal(healthyStatus.legs.length, 3)
    assert.deepEqual(
      healthyStatus.legs.map((l) => [l.id, l.state]),
      [
        ["local", "online"],
        ["shared", "online"],
        ["cache", "standby"],
      ],
    )
    assert.equal(healthyStatus.legs[1]?.endpoint, "http://10.0.0.1:4170")
    assert.equal(healthyStatus.legs[1]?.upstreamEndpoint, "http://couchdb:5984")
    assert.equal(healthyStatus.config.source, "env-override")
    assert.equal(healthyStatus.config.offlineCacheEnabled, true)

    // 2. Attention state: online board with 3 parked conflicts
    const conflictsShared = makeStubSharedStore("http://10.0.0.1:4170", {
      ok: true,
      backend: "remote-cache",
      endpoint: "http://couchdb:5984",
      detail: "couchdb 3.5.3 (dbs ready)",
      offline: {
        enabled: true,
        degraded: false,
        cacheDir,
        snapshotAgeSeconds: 600,
        pendingWrites: 0,
        parkedConflicts: 3,
      },
    })
    const splitConflicts = new SplitStore({
      local: new MemoryStore(),
      localEndpoint: dbPath,
      shared: conflictsShared,
    })
    const conflictsStatus = await inspectBackendTopology(splitConflicts, { env })
    assert.equal(conflictsStatus.state, "attention")
    assert.equal(conflictsStatus.badgeLabel, "Split · 3 conflicts")
    assert.equal(conflictsStatus.legs[2]?.state, "attention")
    assert.equal(conflictsStatus.legs[2]?.stateLabel, "3 conflicts")

    // 3. Degraded state: remote board unreachable, offline cache serving reads
    const degradedShared = makeStubSharedStore("http://10.0.0.1:4170", {
      ok: false,
      backend: "remote-cache",
      endpoint: "http://10.0.0.1:4170",
      detail: "board unreachable",
      offline: {
        enabled: true,
        degraded: true,
        cacheDir,
        snapshotAgeSeconds: 1800,
        pendingWrites: 2,
        parkedConflicts: 0,
      },
    })
    const splitDegraded = new SplitStore({
      local: new MemoryStore(),
      localEndpoint: dbPath,
      shared: degradedShared,
    })
    const degradedStatus = await inspectBackendTopology(splitDegraded, { env })
    assert.equal(degradedStatus.state, "degraded")
    assert.equal(degradedStatus.badgeLabel, "Split · Offline cache")
    assert.equal(degradedStatus.legs[0]?.state, "online")
    assert.equal(degradedStatus.legs[1]?.state, "degraded")
    assert.equal(degradedStatus.legs[2]?.state, "degraded")
  })

  it("reports Local SQLite single-backend topology and serves GET /api/backend + GET /api/tasks", async () => {
    const dir = makeTempDir("rattorney-sqlite-ui-")
    const dbPath = join(dir, "rattorney.db")
    const sqlite = new SqliteStore({ path: dbPath })
    await sqlite.init()

    const server = await startRattorneyUiServer({
      store: sqlite,
      host: "127.0.0.1",
      port: 0,
      env: { RATTORNEY_CONFIG_DIR: dir, CMONIQ_TOOLS_FILE: join(dir, "missing-tools.json") },
    })

    try {
      const backendRes = await fetch(`${server.url}api/backend`)
      assert.equal(backendRes.status, 200)
      const backendPayload = (await backendRes.json()) as { readOnly: boolean; backend: BackendTopologyStatus }
      assert.equal(backendPayload.readOnly, true)
      assert.equal(backendPayload.backend.mode, "local")
      assert.equal(backendPayload.backend.state, "healthy")
      assert.equal(backendPayload.backend.badgeLabel, "Local · SQLite")
      assert.equal(backendPayload.backend.legs.length, 1)
      assert.equal(backendPayload.backend.legs[0]?.endpoint, dbPath)

      const tasksRes = await fetch(`${server.url}api/tasks`)
      assert.equal(tasksRes.status, 200)
      const tasksPayload = (await tasksRes.json()) as { backend?: BackendTopologyStatus }
      assert.equal(tasksPayload.backend?.mode, "local")
      assert.equal(tasksPayload.backend?.badgeLabel, "Local · SQLite")

      const postBackend = await fetch(`${server.url}api/backend`, { method: "POST" })
      assert.equal(postBackend.status, 405)
      assert.equal(postBackend.headers.get("allow"), "GET, HEAD")
    } finally {
      await server.close()
    }
  })

  it("parses opt-in ui.launch.dispatcher seam cleanly and keeps it off by default (SRQ-RAT-213)", () => {
    const dir = makeTempDir("rattorney-dispatcher-cfg-")
    const env = { RATTORNEY_CONFIG_DIR: dir }
    const stubResolve = () => undefined

    // Absent config -> dispatcher omitted
    assert.equal(readUiLaunchConfig(env).dispatcher, undefined)
    assert.equal(inspectLauncher({ env, resolveBinary: stubResolve }).dispatcher, undefined)

    // Explicitly disabled -> dispatcher omitted
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ ui: { launch: { dispatcher: { enabled: false, label: "Supervisor" } } } }),
    )
    assert.equal(readUiLaunchConfig(env).dispatcher, undefined)
    assert.equal(inspectLauncher({ env, resolveBinary: stubResolve }).dispatcher, undefined)

    // Enabled with custom label, pattern, and default summary
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        ui: {
          launch: {
            dispatcher: {
              enabled: true,
              label: "Supervisor",
              session_pattern: "(?:^|[-_])supervisor(?:$|[-_])",
              default_summary: "Ready for unattended execution",
            },
          },
        },
      }),
    )
    const info = inspectLauncher({ env, resolveBinary: stubResolve })
    assert.deepEqual(info.dispatcher, {
      enabled: true,
      label: "Supervisor",
      sessionPattern: "(?:^|[-_])supervisor(?:$|[-_])",
      defaultSummary: "Ready for unattended execution",
    })

    // Invalid regex session_pattern is safely dropped while preserving enabled dispatcher
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ ui: { launch: { dispatcher: { enabled: true, session_pattern: "[broken(" } } } }),
    )
    const fallbackInfo = inspectLauncher({ env, resolveBinary: stubResolve })
    assert.deepEqual(fallbackInfo.dispatcher, {
      enabled: true,
      label: "Autonomous runner",
    })
  })

  it("simplifies top-bar Sync chrome to Refresh on healthy solo local SQLite and restores Sync on split/offline stores (SRQ-RAT-212)", async () => {
    const makeEl = () => ({
      hidden: false,
      textContent: "",
      title: "",
      dataset: {} as Record<string, string>,
      attributes: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attributes[k] = v },
      removeAttribute(k: string) { delete this.attributes[k]; if (k === "data-tone") delete this.dataset.tone },
      addEventListener() {},
      replaceChildren() {},
      contains() { return false },
      querySelector: () => popoverTitle,
    })
    const popoverTitle = { textContent: "Sync & storage" }
    const dom = {
      syncMenuBtn: makeEl(),
      syncBtnDot: makeEl(),
      syncBtnLabel: makeEl(),
      syncPopover: makeEl(),
      backendBtn: makeEl(),
      backendBtnDot: makeEl(),
      backendBtnLabel: makeEl(),
      backendPanel: makeEl(),
    }
    const prevDoc = (globalThis as { document?: unknown }).document
    const prevWin = (globalThis as { window?: unknown }).window
    ;(globalThis as { document?: unknown }).document = { addEventListener() {} }
    ;(globalThis as { window?: unknown }).window = { addEventListener() {} }
    try {
      const mod = await import(new URL("../page/render-backend.js", import.meta.url).href)
      const ctrl = mod.createBackendStatusController(dom as never)
      ctrl.update({
        checkedAt: "2026-12-30T10:00:00Z",
        mode: "local",
        state: "healthy",
        badgeLabel: "Local · SQLite",
        headline: "Local SQLite (single backend)",
        summary: "Local",
        legs: [],
        config: { source: "default", envOverrides: [], configuredBackend: "local", offlineCacheEnabled: false },
      })
      assert.equal(dom.backendBtn.hidden, true)
      assert.equal(dom.syncBtnDot.hidden, true)
      assert.equal(dom.syncBtnLabel.textContent, "Refresh")
      assert.equal(popoverTitle.textContent, "Refresh")

      ctrl.update({
        checkedAt: "2026-12-30T10:01:00Z",
        mode: "split",
        state: "healthy",
        badgeLabel: "Split · SQLite + Remote",
        headline: "Split mode: Local SQLite + Remote Server",
        summary: "Split",
        legs: [],
        config: { source: "config-file", envOverrides: [], configuredBackend: "remote", offlineCacheEnabled: true },
      })
      assert.equal(dom.backendBtn.hidden, false)
      assert.equal(dom.syncBtnDot.hidden, false)
      assert.equal(dom.syncBtnLabel.textContent, "Sync")
      assert.equal(popoverTitle.textContent, "Sync & storage")
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
      ;(globalThis as { window?: unknown }).window = prevWin
    }
  })
})
