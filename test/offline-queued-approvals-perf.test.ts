import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Outbox, collectUniqueOutboxItems } from "../src/store/offline/outbox.js"
import { queuedApprovals } from "../src/store/offline/queued-approvals.js"
import { OfflineCache } from "../src/store/offline/cache.js"
import { resolveLayout } from "../src/store/offline/paths.js"
import { SnapshotCache } from "../src/store/offline/snapshot.js"

test("collectUniqueOutboxItems reads shared outbox once and respects dbs filter", () => {
  const root = mkdtempSync(join(tmpdir(), "rattorney-outbox-perf-"))
  try {
    const caches: OfflineCache[] = []
    for (let i = 0; i < 5; i++) {
      const layout = resolveLayout({ root, serviceKey: "svc", checkoutKey: `co-${i}` })
      const cache = new OfflineCache(layout, new SnapshotCache(layout.snapshotDir), new Outbox(layout.outboxDir, layout.sharedOutboxDir))
      caches.push(cache)
    }

    caches[0]!.queue("tasks", "task:1", "put", "new", { id: "task:1" }, "2026-12-15T00:00:00.000Z")
    caches[1]!.queue("requests", "msg:1", "put", "new", { id: "msg:1" }, "2026-12-15T00:00:01.000Z")
    caches[2]!.queue(
      "approvals",
      "commit:/repo:abc123",
      "ledger",
      "new",
      { repo: "/repo", sha: "abc123", tree: "tree123", requestId: "req-1", sessionId: "ses-1" },
      "2026-12-15T00:00:02.000Z",
    )

    // Spy on list calls to confirm shared outbox is skipped after first cache.
    const skipSharedFlags: boolean[] = []
    const dbFilters: Array<readonly string[] | undefined> = []
    for (const c of caches) {
      const orig = c.outbox.list.bind(c.outbox)
      c.outbox.list = (opts) => {
        skipSharedFlags.push(opts?.skipShared === true)
        dbFilters.push(opts?.dbs)
        return orig(opts)
      }
    }

    const approvals = queuedApprovals(caches)
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0]!.sha, "abc123")
    assert.deepEqual(skipSharedFlags, [false, true, true, true, true])
    for (const dbs of dbFilters) assert.deepEqual(dbs, ["approvals"])

    // Full scan still returns the shared task exactly once.
    const all = collectUniqueOutboxItems(caches)
    assert.equal(all.filter((i) => i.entry.db === "tasks").length, 1)
    assert.equal(all.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("Outbox.remove and OfflineCache.removeToken prune empty shared and per-checkout cache folders", () => {
  const root = mkdtempSync(join(tmpdir(), "rattorney-outbox-prune-"))
  try {
    const layout = resolveLayout({ root, serviceKey: "svc", checkoutKey: "co-empty" })
    const outbox = new Outbox(layout.outboxDir, layout.sharedOutboxDir)
    outbox.put({
      db: "approvals",
      recordId: "commit:/repo:sha1",
      op: "ledger",
      base: "new",
      latest: { repo: "/repo", sha: "sha1", tree: "t1" },
      state: "pending",
      seq: 1,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    })
    outbox.put({
      db: "requests",
      recordId: "msg:1",
      op: "put",
      base: "new",
      latest: { id: "msg:1" },
      state: "pending",
      seq: 2,
      createdAt: "2026-12-15T00:00:01.000Z",
      updatedAt: "2026-12-15T00:00:01.000Z",
    })

    // Removing the only approval prunes shared outbox/approvals while shared requests remains.
    outbox.remove("approvals", "commit:/repo:sha1")
    assert.equal(existsSync(join(layout.sharedOutboxDir, "approvals")), false)
    assert.equal(existsSync(join(layout.sharedOutboxDir, "requests")), true)

    // Removing the last request prunes shared outbox/requests too.
    outbox.remove("requests", "msg:1")
    assert.equal(existsSync(join(layout.sharedOutboxDir, "requests")), false)

    // Removing an offline approval token prunes empty approvals/ and checkouts/<key>/ folders.
    const cache = new OfflineCache(layout, new SnapshotCache(layout.snapshotDir), outbox)
    cache.writeToken({
      id: "token:1",
      schemaVersion: 1,
      type: "approval-token",
      repo: "/repo",
      tree: "t1",
      paths: ["a.txt"],
      requestId: "req:1",
      sessionId: "ses_1",
      createdAt: "2026-12-17T00:00:00.000Z",
    })
    assert.equal(existsSync(layout.checkoutDir), true)
    cache.removeToken("/repo", false)
    assert.equal(existsSync(layout.checkoutDir), false)
    assert.equal(existsSync(join(root, "checkouts")), true)

    // Legacy per-checkout outbox files are also pruned when removed.
    const legacyDir = join(layout.outboxDir, "requests")
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, "msg%3Alegacy.json"), JSON.stringify({ db: "requests", recordId: "msg:legacy" }))
    outbox.remove("requests", "msg:legacy")
    assert.equal(existsSync(layout.checkoutDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
