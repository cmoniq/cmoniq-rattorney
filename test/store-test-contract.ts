import assert from "node:assert/strict"
import test from "node:test"
import {
  ConflictError,
  SchemaVersionError,
  type ApprovalToken,
  type CommitLedgerEntry,
  type Store,
} from "../src/index.js"
import { incidentRecord, memoryRecord, messageRecord, taskRecord } from "./store-test-records.js"

/**
 * The contract every store of rattorney answers (in-memory and local SQLite).
 */

const REPO = "/home/dev/project/.git"

function approvalToken(overrides: Partial<ApprovalToken> = {}): ApprovalToken {
  return {
    id: "",
    schemaVersion: 1,
    type: "approval-token",
    repo: REPO,
    tree: "tree-1",
    paths: ["src/index.ts"],
    pending: false,
    createdAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

function ledgerEntry(overrides: Partial<CommitLedgerEntry> = {}): CommitLedgerEntry {
  return {
    id: "",
    schemaVersion: 1,
    type: "commit-ledger",
    repo: REPO,
    sha: "sha-1",
    tree: "tree-1",
    approvedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

export function storeContract(name: string, makeStore: () => Store): void {
  test(`${name}: messages round-trip, enforce MVCC/schema version, order by stamp, filter, and lookup by request`, async () => {
    const store = makeStore()
    assert.equal(await store.getMessage("msg:missing"), undefined)

    const record = messageRecord()
    const saved = await store.putMessage(record)
    const found = await store.getMessage(record.id)
    assert.equal(saved.id, record.id)
    assert.equal(found?.value.prompt, record.prompt)
    assert.deepEqual(found?.value.requests, record.requests)
    assert.ok(typeof found?.rev === "string" && found.rev.length > 0)

    // Guarded MVCC updates & conflict detection
    const stale = found?.rev
    await store.putMessageIfMatch({ ...record, prompt: "The changed prompt" }, stale)
    const current = (await store.getMessage(record.id))?.rev
    assert.notEqual(current, stale)
    assert.equal((await store.getMessage(record.id))?.value.prompt, "The changed prompt")
    await assert.rejects(
      () => store.putMessageIfMatch({ ...record, prompt: "Stale write" }, stale),
      (err: unknown) => err instanceof ConflictError,
    )
    await assert.rejects(
      () => store.putMessageIfMatch({ ...record, prompt: "Expect missing" }, undefined),
      (err: unknown) => err instanceof ConflictError,
    )
    assert.equal((await store.getMessage(record.id))?.rev, current)
    await assert.rejects(
      () => store.putMessage(messageRecord({ schemaVersion: 99 })),
      (err: unknown) => err instanceof SchemaVersionError,
    )

    // Ordering, filters, and request-id lookup
    const qStore = makeStore()
    await qStore.putMessage(messageRecord({ id: "msg:b", stamp: "2026-12-12T09-00-00-000Z" }))
    await qStore.putMessage(messageRecord({ id: "msg:a", stamp: "2026-12-12T08-00-00-000Z" }))
    await qStore.putMessage(
      messageRecord({
        id: "msg:other",
        session: "ses_b",
        state: "working",
        repo: "/home/dev/other",
        repoCommon: "/home/dev/other/.git",
        requests: [{ id: "2026-12-12T08-00-00-000Z_r2", state: "open" }],
      }),
    )
    assert.deepEqual((await qStore.listMessagesBySession("ses_a")).map((r) => r.id), ["msg:a", "msg:b"])
    assert.deepEqual((await qStore.listAllMessages({ state: "reading" })).map((r) => r.id).sort(), ["msg:a", "msg:b"])
    assert.deepEqual((await qStore.listAllMessages({ repo: "/home/dev/other" })).map((r) => r.id), ["msg:other"])
    assert.deepEqual((await qStore.listAllMessages({ repoCommon: "/home/dev/other/.git" })).map((r) => r.id), ["msg:other"])
    assert.equal((await qStore.findMessageByRequestId("2026-12-12T08-00-00-000Z_r2"))?.id, "msg:other")
    assert.equal(await qStore.findMessageByRequestId("2026-12-12T08-00-00-000Z_r9"), undefined)
  })

  test(`${name}: approval tokens isolate pending/active and delete cleanly; commit ledger tracks SHAs, trees, and order`, async () => {
    const store = makeStore()
    const approval = approvalToken()
    await store.putApprovalToken(approval)
    const found = await store.getApprovalToken(REPO, false)
    assert.equal(found?.tree, approval.tree)
    assert.deepEqual(found?.paths, approval.paths)
    assert.equal(await store.getApprovalToken(REPO, true), undefined)
    await store.deleteApprovalToken(REPO, false)
    assert.equal(await store.getApprovalToken(REPO, false), undefined)

    await store.recordApprovedCommit(ledgerEntry({ sha: "sha-2", tree: "tree-2", approvedAt: "2026-12-12T09:00:00.000Z" }))
    await store.recordApprovedCommit(ledgerEntry({ sha: "sha-1", tree: "tree-1", approvedAt: "2026-12-12T08:00:00.000Z" }))
    assert.equal(await store.isCommitApproved(REPO, "sha-1"), true)
    assert.equal(await store.isCommitApproved(REPO, "sha-9"), false)
    assert.equal(await store.isTreeApproved(REPO, "tree-1"), true)
    assert.equal(await store.isTreeApproved(REPO, "tree-9"), false)
    assert.equal(await store.isTreeApprovedAnywhere("tree-1"), true)
    assert.equal(await store.isTreeApprovedAnywhere("tree-9"), false)
    assert.deepEqual((await store.listApprovedCommits(REPO)).map((e) => e.sha), ["sha-1", "sha-2"])
  })

  test(`${name}: tasks round-trip, enforce MVCC, and filter by project, chain, and status`, async () => {
    const store = makeStore()
    const task = taskRecord()
    await store.putTask(task)
    const found = await store.getTask(task.id)
    assert.equal(found?.value.title, task.title)
    assert.equal(found?.value.project, task.project)
    assert.equal(typeof found?.rev, "string")

    const stale = found?.rev
    await store.putTaskIfMatch({ ...task, title: "First" }, stale)
    const current = (await store.getTask(task.id))?.rev
    await assert.rejects(
      () => store.putTaskIfMatch({ ...task, title: "Second" }, stale),
      (err: unknown) => err instanceof ConflictError,
    )
    assert.equal((await store.getTask(task.id))?.rev, current)

    const fStore = makeStore()
    await fStore.putTask(taskRecord({ id: "task:a" }))
    await fStore.putTask(taskRecord({ id: "task:b", project: "reqcoon", chain: "other-chain" }))
    await fStore.putTask(taskRecord({ id: "task:c", status: "resolved" }))
    assert.deepEqual((await fStore.listTasks({ project: "rattorney" })).map((t) => t.value.id), ["task:a", "task:c"])
    assert.deepEqual((await fStore.listTasks({ chain: "other-chain" })).map((t) => t.value.id), ["task:b"])
    assert.deepEqual((await fStore.listTasks({ status: "resolved" })).map((t) => t.value.id), ["task:c"])
  })

  test(`${name}: incidents round-trip, enforce MVCC, and filter by project and status`, async () => {
    const store = makeStore()
    const incident = incidentRecord()
    await store.putIncident(incident)
    const found = await store.getIncident(incident.id)
    assert.equal(found?.value.title, incident.title)
    assert.equal(typeof found?.rev, "string")

    const stale = found?.rev
    await store.putIncidentIfMatch({ ...incident, title: "First" }, stale)
    await assert.rejects(
      () => store.putIncidentIfMatch({ ...incident, title: "Second" }, stale),
      (err: unknown) => err instanceof ConflictError,
    )

    const fStore = makeStore()
    await fStore.putIncident(incidentRecord({ id: "inc:a" }))
    await fStore.putIncident(incidentRecord({ id: "inc:b", project: "reqcoon" }))
    await fStore.putIncident(incidentRecord({ id: "inc:c", status: "resolved" }))
    assert.deepEqual((await fStore.listIncidents({ project: "rattorney" })).map((i) => i.value.id), ["inc:a", "inc:c"])
    assert.deepEqual((await fStore.listIncidents({ status: "resolved" })).map((i) => i.value.id), ["inc:c"])
  })

  test(`${name}: memories are write-once, filter by tag/date/supersedes, and sort by date then id`, async () => {
    const store = makeStore()
    const memory = memoryRecord()
    const created = await store.putMemory(memory)
    assert.equal(created.value.body, memory.body)
    await assert.rejects(
      () => store.putMemory({ ...memory, body: "Different" }),
      (err: unknown) => err instanceof ConflictError,
    )
    assert.equal((await store.getMemory(memory.id))?.value.body, memory.body)

    const fStore = makeStore()
    await fStore.putMemory(memoryRecord({ id: "mem:b", kind: "decision", tags: ["store"], date: "2026-12-12" }))
    await fStore.putMemory(memoryRecord({ id: "mem:a", kind: "mechanism", tags: ["store"], date: "2026-12-12" }))
    await fStore.putMemory(memoryRecord({ id: "mem:c", kind: "decision", tags: ["other"], supersedes: ["mem_a"], date: "2026-12-14" }))
    assert.deepEqual((await fStore.listMemories()).map((m) => m.value.id), ["mem:a", "mem:b", "mem:c"])
    assert.deepEqual((await fStore.listMemories({ tags: ["store"] })).map((m) => m.value.id), ["mem:a", "mem:b"])
    assert.deepEqual((await fStore.listMemories({ kind: "decision" })).map((m) => m.value.id), ["mem:b", "mem:c"])
    assert.deepEqual((await fStore.listMemories({ kind: "mechanism" })).map((m) => m.value.id), ["mem:a"])
    assert.deepEqual((await fStore.listMemories({ since: "2026-12-13" })).map((m) => m.value.id), ["mem:c"])
    assert.deepEqual((await fStore.listMemories({ until: "2026-12-13" })).map((m) => m.value.id), ["mem:a", "mem:b"])
    assert.deepEqual((await fStore.listMemories({ supersedes: "mem_a" })).map((m) => m.value.id), ["mem:c"])
  })
}
