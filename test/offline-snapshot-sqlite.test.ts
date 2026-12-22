import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { pruneEmptyTree } from "../src/store/offline/files.js"
import { listCheckoutKeys, pruneEmptyCheckoutDirs } from "../src/store/offline/paths.js"
import { SnapshotCache, type SnapshotDoc } from "../src/store/offline/snapshot.js"

const tempDirs: string[] = []
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-snapshot-sqlite-"))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

test("SnapshotCache does not create snapshotDir on pure reads when empty", () => {
  const dir = join(scratchDir(), "missing-snapshot")
  const cache = new SnapshotCache(dir)
  assert.equal(cache.readDoc("tasks", "task:1"), undefined)
  assert.equal(cache.readDocs("tasks").size, 0)
  assert.deepEqual(cache.readLedger("repo:1"), [])
  assert.equal(cache.pulledAt("tasks"), undefined)
  assert.equal(existsSync(dir), false)
  cache.close()
})

test("SnapshotCache supports O(1) putDoc, readDoc, removeDoc, clearDocs, and ledger round-trips", () => {
  const dir = scratchDir()
  const cache = new SnapshotCache(dir)
  try {
    cache.putDoc("tasks", "t-1", { id: "t-1", title: "first" }, "1-aaa")
    cache.putDoc("tasks", "t-2", { id: "t-2", title: "second" })

    assert.deepEqual(cache.readDoc("tasks", "t-1"), {
      value: { id: "t-1", title: "first" },
      rev: "1-aaa",
    })
    assert.deepEqual(cache.readDoc("tasks", "t-2"), {
      value: { id: "t-2", title: "second" },
    })
    assert.equal(cache.readDoc("tasks", "missing"), undefined)
    assert.ok(cache.pulledAt("tasks"), "putDoc initializes pulledAt metadata")

    cache.removeDoc("tasks", "t-1")
    assert.equal(cache.readDoc("tasks", "t-1"), undefined)
    assert.equal(cache.readDocs("tasks").size, 1)

    cache.writeLedger("repo:a", [
      {
        commitSha: "abc123",
        repo: "repo:a",
        branch: "main",
        approvedAt: "2026-12-18T00:00:00.000Z",
        requestId: "req-1",
      } as never,
    ])
    assert.equal(cache.readLedger("repo:a").length, 1)
    assert.equal(cache.readLedger("repo:other").length, 0)

    cache.clearDocs("tasks")
    assert.equal(cache.readDocs("tasks").size, 0)
    assert.equal(cache.pulledAt("tasks"), undefined)
  } finally {
    cache.close()
  }
})

test("SnapshotCache.mergeDocs preserves existing revisions when incoming docs omit rev", () => {
  const dir = scratchDir()
  const cache = new SnapshotCache(dir)
  try {
    cache.putDoc("incidents", "inc:1", { id: "inc:1", text: "v1" }, "2-keepme")
    cache.putDoc("incidents", "inc:2", { id: "inc:2", text: "v1" }, "1-old")

    const incoming = new Map<string, SnapshotDoc<{ id: string; text: string }>>([
      ["inc:1", { value: { id: "inc:1", text: "v2" } }],
      ["inc:2", { value: { id: "inc:2", text: "v2" }, rev: "2-new" }],
      ["inc:3", { value: { id: "inc:3", text: "fresh" } }],
    ])
    cache.mergeDocs("incidents", incoming)

    assert.deepEqual(cache.readDoc("incidents", "inc:1"), {
      value: { id: "inc:1", text: "v2" },
      rev: "2-keepme",
    })
    assert.deepEqual(cache.readDoc("incidents", "inc:2"), {
      value: { id: "inc:2", text: "v2" },
      rev: "2-new",
    })
    assert.deepEqual(cache.readDoc("incidents", "inc:3"), {
      value: { id: "inc:3", text: "fresh" },
    })
  } finally {
    cache.close()
  }
})

test("SnapshotCache migrates legacy JSON snapshot files once and deletes them", () => {
  const dir = scratchDir()
  const pulledAt = "2026-12-18T12:00:00.000Z"
  writeFileSync(
    join(dir, "tasks.json"),
    JSON.stringify({
      pulledAt,
      docs: {
        "task:legacy": { value: { id: "task:legacy", title: "migrated" }, rev: "3-rev" },
      },
    }),
    "utf8",
  )
  writeFileSync(
    join(dir, "approvals.json"),
    JSON.stringify({
      pulledAt,
      ledger: {
        "repo:legacy": [{ commitSha: "deadbeef", repo: "repo:legacy" }],
      },
    }),
    "utf8",
  )

  const cache = new SnapshotCache(dir)
  try {
    assert.deepEqual(cache.readDoc("tasks", "task:legacy"), {
      value: { id: "task:legacy", title: "migrated" },
      rev: "3-rev",
    })
    assert.equal(cache.pulledAt("tasks"), pulledAt)
    assert.equal(cache.readLedger("repo:legacy").length, 1)
    assert.equal(existsSync(join(dir, "tasks.json")), false, "legacy tasks.json is deleted after migration")
    assert.equal(existsSync(join(dir, "approvals.json")), false, "legacy approvals.json is deleted after migration")
    assert.equal(existsSync(join(dir, "snapshot.db")), true, "snapshot.db is created")
  } finally {
    cache.close()
  }
})

test("SnapshotCache heals a corrupt snapshot.db instead of crashing", () => {
  const dir = scratchDir()
  writeFileSync(join(dir, "snapshot.db"), "not a valid sqlite database file", "utf8")

  const cache = new SnapshotCache(dir)
  try {
    assert.equal(cache.readDoc("tasks", "task:1"), undefined)
    cache.putDoc("tasks", "task:1", { id: "task:1" }, "1-healed")
    assert.deepEqual(cache.readDoc("tasks", "task:1"), {
      value: { id: "task:1" },
      rev: "1-healed",
    })
  } finally {
    cache.close()
  }
})

test("SnapshotCache shares WAL state cleanly across multiple instances and keeps point ops fast", () => {
  const dir = scratchDir()
  const writer = new SnapshotCache(dir)
  const reader = new SnapshotCache(dir)
  try {
    const bulk = new Map<string, SnapshotDoc<{ id: string; body: string }>>()
    for (let i = 0; i < 1000; i += 1) {
      bulk.set(`task:${i}`, { value: { id: `task:${i}`, body: "x".repeat(512) }, rev: `1-${i}` })
    }
    writer.replaceDocs("tasks", bulk, "2026-12-18T12:00:00.000Z")

    const startedAt = Date.now()
    for (let i = 0; i < 50; i += 1) {
      writer.putDoc("tasks", `task:${i}`, { id: `task:${i}`, body: "updated" }, `2-${i}`)
      const readBack = reader.readDoc<{ id: string; body: string }>("tasks", `task:${i}`)
      assert.equal(readBack?.rev, `2-${i}`)
      assert.equal(readBack?.value.body, "updated")
    }
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 2000, `expected 50 point write+read ops on 1000-doc snapshot to stay fast, took ${elapsedMs}ms`)
  } finally {
    reader.close()
    writer.close()
  }
})

test("pruneEmptyTree and pruneEmptyCheckoutDirs remove nested empty sibling folders while preserving files", () => {
  const cacheRoot = scratchDir()
  const emptyCheckout = join(cacheRoot, "checkouts", "aaaa1111")
  mkdirSync(join(emptyCheckout, "approvals"), { recursive: true })
  mkdirSync(join(emptyCheckout, "pending"), { recursive: true })

  const activeCheckout = join(cacheRoot, "checkouts", "bbbb2222")
  mkdirSync(join(activeCheckout, "approvals"), { recursive: true })
  mkdirSync(join(activeCheckout, "pending"), { recursive: true })
  writeFileSync(join(activeCheckout, "approvals", "token.json"), "{}", "utf8")

  const pruned = pruneEmptyCheckoutDirs(cacheRoot)
  assert.equal(pruned, 1)
  assert.equal(existsSync(emptyCheckout), false, "empty checkout tree with sibling subdirs is pruned")
  assert.equal(existsSync(activeCheckout), true, "checkout with a file is preserved")
  assert.equal(existsSync(join(activeCheckout, "pending")), false, "empty sibling subdir inside active checkout is pruned")
  assert.equal(existsSync(join(activeCheckout, "approvals", "token.json")), true, "file inside active checkout is untouched")
  assert.deepEqual(listCheckoutKeys(cacheRoot), ["bbbb2222"])

  // Once the last file is removed, pruning the checkout dir removes the whole tree.
  rmSync(join(activeCheckout, "approvals", "token.json"))
  assert.equal(pruneEmptyTree(activeCheckout), true)
  assert.deepEqual(listCheckoutKeys(cacheRoot), [])
})
