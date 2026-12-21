import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { SqliteStore } from "../src/index.js"
import { memoryRecord, messageRecord } from "./store-test-records.js"

/**
 * The local SQLite store keeps its records in a file of the machine.
 *
 * The contract of the store is proved elsewhere - here the file itself is the subject: it
 * is created where it was named, it holds the records after the store was closed, and a
 * second store of the same file finds them.
 *
 * Proves TST-RAT-150 — the system requirements whose proof this suite carries.
 */

test("the local store creates the file of the database where it was named", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-sqlite-"))
  const path = join(dir, "nested", "rattorney.db")
  try {
    const store = new SqliteStore({ path })
    await store.init()

    assert.equal(existsSync(path), true)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the records of the local store survive the closing of the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-sqlite-"))
  const path = join(dir, "rattorney.db")
  try {
    const first = new SqliteStore({ path })
    await first.putMessage(messageRecord())
    await first.putMemory(memoryRecord())
    first.close()

    const second = new SqliteStore({ path })
    assert.equal((await second.getMessage(messageRecord().id))?.value.prompt, messageRecord().prompt)
    assert.equal((await second.getMemory(memoryRecord().id))?.value.body, memoryRecord().body)
    second.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the local store answers for its health with the path of its file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-sqlite-"))
  const path = join(dir, "rattorney.db")
  try {
    const store = new SqliteStore({ path })

    const health = await store.health()

    assert.equal(health.ok, true)
    assert.equal(health.backend, "sqlite")
    assert.equal(health.endpoint, path)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
