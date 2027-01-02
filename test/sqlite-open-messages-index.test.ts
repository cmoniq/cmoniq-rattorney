import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, it } from "node:test"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../src/core/model.js"
import {
  REQUEST_ACCEPTED,
  REQUEST_OPEN,
  REQUEST_SUPERSEDED,
  REQUEST_UNCONFIRMED,
  STATE_ACCEPTED,
  STATE_READING,
  STATE_WORKING,
} from "../src/core/states.js"
import { SqliteStore } from "../src/store/sqlite/sqlite-store.js"

function makeMessage(overrides: Partial<MessageRecord> & { id: string; session: string; stamp: string }): MessageRecord {
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    received: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:05:00.000Z",
    state: STATE_WORKING,
    prompt: "Run task",
    requests: [],
    ...overrides,
  }
}

describe("SQLite open-messages partial index and legacy migration", () => {
  it("indexes open messages so listAllMessages({ openOnly: true }) avoids full table scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-open-idx-"))
    const dbPath = join(dir, "rattorney.db")
    try {
      const store = new SqliteStore({ path: dbPath })
      await store.init()
      for (let i = 0; i < 40; i += 1) {
        const stamp = `2026-12-20T10-00-${String(i).padStart(2, "0")}-000Z`
        await store.putMessage(
          makeMessage({
            id: `msg:${stamp}:ses-closed-${i}`,
            session: `ses-closed-${i}`,
            stamp,
            state: STATE_ACCEPTED,
            requests: [
              {
                id: `${stamp}_r1`,
                state: REQUEST_ACCEPTED,
                reading: { title: `Closed ${i}` },
                decision: { kind: "accepted", at: "2026-12-20T11:00:00.000Z" },
              },
            ],
          }),
        )
      }
      await store.putMessage(
        makeMessage({
          id: "msg:2026-12-30T10-00-00-000Z:ses-open",
          session: "ses-open",
          stamp: "2026-12-30T10-00-00-000Z",
          repo: "/repo/a",
          requests: [{ id: "2026-12-30T10-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Still open" } }],
        }),
      )
      await store.putMessage(
        makeMessage({
          id: "msg:2026-12-30T10-01-00-000Z:ses-unconfirmed",
          session: "ses-unconfirmed",
          stamp: "2026-12-30T10-01-00-000Z",
          repo: "/repo/b",
          requests: [{ id: "2026-12-30T10-01-00-000Z_r1", state: REQUEST_UNCONFIRMED, reading: { title: "Unconfirmed" } }],
        }),
      )

      const open = await store.listAllMessages({ openOnly: true })
      assert.deepEqual(
        open.map((m) => m.session),
        ["ses-open", "ses-unconfirmed"],
      )
      const openRepoA = await store.listAllMessages({ openOnly: true, repo: "/repo/a" })
      assert.deepEqual(
        openRepoA.map((m) => m.session),
        ["ses-open"],
      )
      store.close()

      const ro = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const idx = ro
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'documents_open_messages'")
          .get() as { name?: string } | undefined
        assert.equal(idx?.name, "documents_open_messages", "expected partial index documents_open_messages")
        const plan = ro
          .prepare(
            "EXPLAIN QUERY PLAN SELECT * FROM documents WHERE kind = ? AND (kind = 'message' AND (has_open_requests = '1' OR has_open_requests IS NULL)) ORDER BY stamp ASC, rowid ASC",
          )
          .all("message") as Array<{ detail?: string }>
        assert.ok(
          plan.some((row) => (row.detail ?? "").includes("USING INDEX documents_open_messages")),
          `expected documents_open_messages index in query plan, got: ${JSON.stringify(plan)}`,
        )
      } finally {
        ro.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("migrates legacy SQLite databases without has_open_requests and keeps the index synced with legacy writers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-legacy-sqlite-"))
    const dbPath = join(dir, "rattorney.db")
    try {
      const legacy = new DatabaseSync(dbPath)
      legacy.exec(`
        CREATE TABLE documents (
          kind TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, payload TEXT NOT NULL,
          session TEXT, stamp TEXT, state TEXT, repo TEXT, repo_common TEXT, request_ids TEXT,
          project TEXT, chain TEXT, status TEXT, created_at TEXT, date TEXT, tags TEXT,
          supersedes TEXT, sha TEXT, tree TEXT, approved_at TEXT,
          PRIMARY KEY (kind, id)
        );
      `)
      const closedMsg = makeMessage({
        id: "msg:2026-12-20T09-00-00-000Z:ses-old-closed",
        session: "ses-old-closed",
        stamp: "2026-12-20T09-00-00-000Z",
        state: STATE_ACCEPTED,
        requests: [{ id: "old_r1", state: REQUEST_ACCEPTED, reading: { title: "Done" } }],
      })
      const openMsg = makeMessage({
        id: "msg:2026-12-20T09-05-00-000Z:ses-old-open",
        session: "ses-old-open",
        stamp: "2026-12-20T09-05-00-000Z",
        state: STATE_WORKING,
        requests: [{ id: "old_r2", state: REQUEST_OPEN, reading: { title: "Open before migration" } }],
      })
      const ins = legacy.prepare(
        "INSERT INTO documents (kind, id, rev, payload, session, stamp, state, request_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      ins.run("message", closedMsg.id, 1, JSON.stringify(closedMsg), closedMsg.session, closedMsg.stamp, closedMsg.state, '["old_r1"]')
      ins.run("message", openMsg.id, 1, JSON.stringify(openMsg), openMsg.session, openMsg.stamp, openMsg.state, '["old_r2"]')
      legacy.close()

      const store = new SqliteStore({ path: dbPath })
      await store.init()
      assert.deepEqual(
        (await store.listAllMessages({ openOnly: true })).map((m) => m.session),
        ["ses-old-open"],
      )

      const legacyWriter = new DatabaseSync(dbPath)
      try {
        const legacyMsg = makeMessage({
          id: "msg:2026-12-30T11-00-00-000Z:ses-legacy-writer",
          session: "ses-legacy-writer",
          stamp: "2026-12-30T11-00-00-000Z",
          state: STATE_READING,
          requests: [],
        })
        legacyWriter
          .prepare(
            "INSERT INTO documents (kind, id, rev, payload, session, stamp, state, request_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run("message", legacyMsg.id, 1, JSON.stringify(legacyMsg), legacyMsg.session, legacyMsg.stamp, legacyMsg.state, "[]")
        assert.deepEqual(
          (await store.listAllMessages({ openOnly: true })).map((m) => m.session),
          ["ses-old-open"],
        )

        const upgradedMsg: MessageRecord = {
          ...legacyMsg,
          state: STATE_WORKING,
          requests: [{ id: "legacy_r1", state: REQUEST_OPEN, reading: { title: "Added by old process" } }],
        }
        legacyWriter
          .prepare("UPDATE documents SET rev = 2, payload = ?, state = ?, request_ids = ? WHERE kind = 'message' AND id = ?")
          .run(JSON.stringify(upgradedMsg), upgradedMsg.state, '["legacy_r1"]', legacyMsg.id)
        assert.deepEqual(
          (await store.listAllMessages({ openOnly: true })).map((m) => m.session),
          ["ses-old-open", "ses-legacy-writer"],
        )

        const concludedMsg: MessageRecord = {
          ...upgradedMsg,
          state: STATE_ACCEPTED,
          requests: [{ id: "legacy_r1", state: REQUEST_SUPERSEDED, reading: { title: "Added by old process" } }],
        }
        legacyWriter
          .prepare("UPDATE documents SET rev = 3, payload = ?, state = ? WHERE kind = 'message' AND id = ?")
          .run(JSON.stringify(concludedMsg), concludedMsg.state, legacyMsg.id)
        assert.deepEqual(
          (await store.listAllMessages({ openOnly: true })).map((m) => m.session),
          ["ses-old-open"],
        )
      } finally {
        legacyWriter.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
