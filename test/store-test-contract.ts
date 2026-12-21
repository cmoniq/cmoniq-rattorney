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
 * The contract every store of rattorney answers.
 *
 * The suite runs against each implementation of the store seam: the in-memory store of the
 * tests and the local SQLite store of the workstation. A store that answers differently
 * from the others breaks a caller that does not know which store it holds.
 */

const REPO = "/home/dev/project/.git"

/** The approval token of one repository. */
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

/** The ledger entry of one approved commit. */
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

/**
 * Run the contract against one store.
 *
 * The name names the implementation in the title of every check, so a failure says which
 * store broke the contract.
 */
export function storeContract(name: string, makeStore: () => Store): void {
  test(`${name}: a message record is stored and read back with a revision`, async () => {
    const store = makeStore()
    const record = messageRecord()

    const saved = await store.putMessage(record)
    const found = await store.getMessage(record.id)

    assert.equal(saved.id, record.id)
    assert.equal(found?.value.prompt, record.prompt)
    assert.deepEqual(found?.value.requests, record.requests)
    assert.equal(typeof found?.rev, "string")
    assert.ok((found?.rev ?? "").length > 0)
  })

  test(`${name}: a message that is not there is not found`, async () => {
    const store = makeStore()
    assert.equal(await store.getMessage("msg:missing"), undefined)
  })

  test(`${name}: a write that carries the current revision lands and moves the revision on`, async () => {
    const store = makeStore()
    const record = messageRecord()
    await store.putMessage(record)
    const before = (await store.getMessage(record.id))?.rev

    await store.putMessageIfMatch({ ...record, prompt: "The changed prompt" }, before)

    const after = await store.getMessage(record.id)
    assert.equal(after?.value.prompt, "The changed prompt")
    assert.notEqual(after?.rev, before)
  })

  test(`${name}: a write that carries a stale revision is refused`, async () => {
    const store = makeStore()
    const record = messageRecord()
    await store.putMessage(record)
    const stale = (await store.getMessage(record.id))?.rev
    await store.putMessageIfMatch({ ...record, prompt: "The first change" }, stale)
    const current = (await store.getMessage(record.id))?.rev

    await assert.rejects(
      () => store.putMessageIfMatch({ ...record, prompt: "The second change" }, stale),
      (err: unknown) => err instanceof ConflictError,
    )
    assert.equal((await store.getMessage(record.id))?.rev, current)
  })

  test(`${name}: a guarded write that expects a message that is not there is refused`, async () => {
    const store = makeStore()
    const record = messageRecord()
    await store.putMessage(record)

    await assert.rejects(
      () => store.putMessageIfMatch({ ...record, prompt: "The changed prompt" }, undefined),
      (err: unknown) => err instanceof ConflictError,
    )
  })

  test(`${name}: a message of a newer schema is refused`, async () => {
    const store = makeStore()
    await assert.rejects(
      () => store.putMessage(messageRecord({ schemaVersion: 99 })),
      (err: unknown) => err instanceof SchemaVersionError,
    )
  })

  test(`${name}: the messages of a session are listed in the order of their stamps`, async () => {
    const store = makeStore()
    await store.putMessage(messageRecord({ id: "msg:b", stamp: "2026-12-12T09-00-00-000Z" }))
    await store.putMessage(messageRecord({ id: "msg:a", stamp: "2026-12-12T08-00-00-000Z" }))
    await store.putMessage(messageRecord({ id: "msg:other", session: "ses_b" }))

    const listed = await store.listMessagesBySession("ses_a")

    assert.deepEqual(listed.map((record) => record.id), ["msg:a", "msg:b"])
  })

  test(`${name}: the messages are filtered by state, repository and common repository`, async () => {
    const store = makeStore()
    await store.putMessage(messageRecord({ id: "msg:a" }))
    await store.putMessage(
      messageRecord({ id: "msg:b", state: "working", repo: "/home/dev/other", repoCommon: "/home/dev/other/.git" }),
    )

    assert.deepEqual((await store.listAllMessages({ state: "reading" })).map((r) => r.id), ["msg:a"])
    assert.deepEqual((await store.listAllMessages({ repo: "/home/dev/other" })).map((r) => r.id), ["msg:b"])
    assert.deepEqual(
      (await store.listAllMessages({ repoCommon: "/home/dev/other/.git" })).map((r) => r.id),
      ["msg:b"],
    )
  })

  test(`${name}: the message of a request id is found`, async () => {
    const store = makeStore()
    await store.putMessage(messageRecord({ id: "msg:a" }))
    await store.putMessage(
      messageRecord({ id: "msg:b", requests: [{ id: "2026-12-12T08-00-00-000Z_r2", state: "open" }] }),
    )

    assert.equal((await store.findMessageByRequestId("2026-12-12T08-00-00-000Z_r2"))?.id, "msg:b")
    assert.equal(await store.findMessageByRequestId("2026-12-12T08-00-00-000Z_r9"), undefined)
  })

  test(`${name}: the approval token of a repository is kept, and the pending one apart`, async () => {
    const store = makeStore()
    const approval = approvalToken()

    await store.putApprovalToken(approval)

    const found = await store.getApprovalToken(REPO, false)
    assert.equal(found?.tree, approval.tree)
    assert.deepEqual(found?.paths, approval.paths)
    assert.equal(await store.getApprovalToken(REPO, true), undefined)
  })

  test(`${name}: an approval token that is not used is dropped`, async () => {
    const store = makeStore()
    await store.putApprovalToken(approvalToken())

    await store.deleteApprovalToken(REPO, false)

    assert.equal(await store.getApprovalToken(REPO, false), undefined)
  })

  test(`${name}: an approved commit is in the ledger and its content is approved with it`, async () => {
    const store = makeStore()
    await store.recordApprovedCommit(ledgerEntry())

    assert.equal(await store.isCommitApproved(REPO, "sha-1"), true)
    assert.equal(await store.isCommitApproved(REPO, "sha-2"), false)
    assert.equal(await store.isTreeApproved(REPO, "tree-1"), true)
    assert.equal(await store.isTreeApproved(REPO, "tree-2"), false)
    assert.equal(await store.isTreeApprovedAnywhere("tree-1"), true)
    assert.equal(await store.isTreeApprovedAnywhere("tree-2"), false)
  })

  test(`${name}: the approved commits of a repository are listed oldest first`, async () => {
    const store = makeStore()
    await store.recordApprovedCommit(ledgerEntry({ sha: "sha-2", approvedAt: "2026-12-12T09:00:00.000Z" }))
    await store.recordApprovedCommit(ledgerEntry({ sha: "sha-1", approvedAt: "2026-12-12T08:00:00.000Z" }))

    const listed = await store.listApprovedCommits(REPO)

    assert.deepEqual(listed.map((entry) => entry.sha), ["sha-1", "sha-2"])
  })

  test(`${name}: a task is stored and read back with a revision`, async () => {
    const store = makeStore()
    const task = taskRecord()

    await store.putTask(task)
    const found = await store.getTask(task.id)

    assert.equal(found?.value.title, task.title)
    assert.equal(found?.value.project, task.project)
    assert.equal(typeof found?.rev, "string")
  })

  test(`${name}: a guarded task write that carries a stale revision is refused`, async () => {
    const store = makeStore()
    const task = taskRecord()
    await store.putTask(task)
    const stale = (await store.getTask(task.id))?.rev
    await store.putTaskIfMatch({ ...task, title: "The first title" }, stale)
    const current = (await store.getTask(task.id))?.rev

    await assert.rejects(
      () => store.putTaskIfMatch({ ...task, title: "The second title" }, stale),
      (err: unknown) => err instanceof ConflictError,
    )
    assert.equal((await store.getTask(task.id))?.rev, current)
  })

  test(`${name}: the tasks are filtered by project, chain and status`, async () => {
    const store = makeStore()
    await store.putTask(taskRecord({ id: "task:a" }))
    await store.putTask(taskRecord({ id: "task:b", project: "reqcoon", chain: "other-chain" }))
    await store.putTask(taskRecord({ id: "task:c", status: "resolved" }))

    assert.deepEqual((await store.listTasks({ project: "rattorney" })).map((t) => t.value.id), ["task:a", "task:c"])
    assert.deepEqual((await store.listTasks({ chain: "other-chain" })).map((t) => t.value.id), ["task:b"])
    assert.deepEqual((await store.listTasks({ status: "resolved" })).map((t) => t.value.id), ["task:c"])
  })

  test(`${name}: an incident is stored and read back with a revision`, async () => {
    const store = makeStore()
    const incident = incidentRecord()

    await store.putIncident(incident)
    const found = await store.getIncident(incident.id)

    assert.equal(found?.value.title, incident.title)
    assert.equal(typeof found?.rev, "string")
  })

  test(`${name}: a guarded incident write that carries a stale revision is refused`, async () => {
    const store = makeStore()
    const incident = incidentRecord()
    await store.putIncident(incident)
    const stale = (await store.getIncident(incident.id))?.rev
    await store.putIncidentIfMatch({ ...incident, title: "The first title" }, stale)

    await assert.rejects(
      () => store.putIncidentIfMatch({ ...incident, title: "The second title" }, stale),
      (err: unknown) => err instanceof ConflictError,
    )
  })

  test(`${name}: the incidents are filtered by project and status`, async () => {
    const store = makeStore()
    await store.putIncident(incidentRecord({ id: "inc:a" }))
    await store.putIncident(incidentRecord({ id: "inc:b", project: "reqcoon" }))
    await store.putIncident(incidentRecord({ id: "inc:c", status: "resolved" }))

    assert.deepEqual(
      (await store.listIncidents({ project: "rattorney" })).map((i) => i.value.id),
      ["inc:a", "inc:c"],
    )
    assert.deepEqual((await store.listIncidents({ status: "resolved" })).map((i) => i.value.id), ["inc:c"])
  })

  test(`${name}: a memory is created once - a second write is refused`, async () => {
    const store = makeStore()
    const memory = memoryRecord()

    const created = await store.putMemory(memory)

    assert.equal(created.value.body, memory.body)
    await assert.rejects(
      () => store.putMemory({ ...memory, body: "A different body" }),
      (err: unknown) => err instanceof ConflictError,
    )
    assert.equal((await store.getMemory(memory.id))?.value.body, memory.body)
  })

  test(`${name}: the memories are filtered by tag, date and the memory they supersede`, async () => {
    const store = makeStore()
    await store.putMemory(memoryRecord({ id: "mem:a" }))
    await store.putMemory(memoryRecord({ id: "mem:b", tags: ["store"], date: "2026-12-13" }))
    await store.putMemory(
      memoryRecord({ id: "mem:c", tags: ["other"], supersedes: ["mem_a"], date: "2026-12-14" }),
    )

    assert.deepEqual((await store.listMemories({ tags: ["store"] })).map((m) => m.value.id), ["mem:a", "mem:b"])
    assert.deepEqual((await store.listMemories({ since: "2026-12-13" })).map((m) => m.value.id), ["mem:b", "mem:c"])
    assert.deepEqual((await store.listMemories({ until: "2026-12-13" })).map((m) => m.value.id), ["mem:a", "mem:b"])
    assert.deepEqual((await store.listMemories({ supersedes: "mem_a" })).map((m) => m.value.id), ["mem:c"])
  })

  test(`${name}: the memories are listed by date and then by id`, async () => {
    const store = makeStore()
    await store.putMemory(memoryRecord({ id: "mem:b", date: "2026-12-12" }))
    await store.putMemory(memoryRecord({ id: "mem:a", date: "2026-12-12" }))
    await store.putMemory(memoryRecord({ id: "mem:c", date: "2026-12-13" }))

    assert.deepEqual((await store.listMemories()).map((m) => m.value.id), ["mem:a", "mem:b", "mem:c"])
  })
}
