import assert from "node:assert/strict"
import test from "node:test"
import { type Store } from "../src/index.js"
import { taskRecord } from "./store-test-records.js"

/**
 * The contract of the change feed, proved against every store that knows it.
 *
 * The feed is optional on the store interface: a store that does not have it (the service of
 * an older release) answers 404, and the client falls back to the full pull. A store that
 * has it answers the same way every time - that is what this contract holds.
 */
export function storeChangeFeedContract(name: string, makeStore: () => Store): void {
  test(`${name}: the change feed answers the changes since a cursor, with the revisions of the documents`, async (t) => {
    const store = makeStore()
    if (!store.changesSince) {
      t.skip("the store does not know the change feed - the caller falls back to the full pull")
      return
    }

    const task = taskRecord()
    await store.putTask(task)
    const cold = await store.changesSince("tasks", undefined)
    const created = cold.results.find((entry) => entry.id === task.id)
    assert.ok(created, "the feed carries the new document")
    assert.equal(created.deleted, false)
    assert.equal(created.rev, (await store.getTask(task.id))?.rev, "the feed carries the revision")
    assert.equal((created.doc as { title?: string } | undefined)?.title, task.title)

    const warm = await store.changesSince("tasks", cold.cursor)
    assert.deepEqual(warm.results, [], "nothing changed since the cursor")

    await store.putTaskIfMatch({ ...task, title: "The changed title" }, created.rev)
    const changed = await store.changesSince("tasks", cold.cursor)
    const delta = changed.results.find((entry) => entry.id === task.id)
    assert.ok(delta, "the feed carries the change")
    assert.notEqual(delta.rev, created.rev, "the change carries the new revision")
    assert.equal((delta.doc as { title?: string } | undefined)?.title, "The changed title")
    assert.notEqual(changed.cursor, cold.cursor, "the cursor moved on")
  })
}
