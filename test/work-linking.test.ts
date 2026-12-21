import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  type RequirementRefs,
  type WorkIncidentView,
  type WorkLinkPort,
  type WorkTaskView,
  type WorkWriteOptions,
  type WorkWriteResult,
} from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"

/** The lease the work engine hands out by default.
 * Proves TST-RAT-013, TST-RAT-042 — the system requirements whose proof this suite carries.
 */
const LEASE_MS = 30 * 60 * 1000

/**
 * The work engine, in memory.
 *
 * It behaves like the real one where the linking depends on it: the claim fences the writes
 * of another session, the lease expires, and the arrays of a patch replace the stored ones.
 */
class FakeWorkEngine implements WorkLinkPort {
  tasks = new Map<string, WorkTaskView>()
  incidents = new Map<string, WorkIncidentView>()

  addTask(task: WorkTaskView): WorkTaskView {
    this.tasks.set(task.id, task)
    return task
  }

  addIncident(incident: WorkIncidentView): WorkIncidentView {
    this.incidents.set(incident.id, incident)
    return incident
  }

  task(id: string): WorkTaskView {
    const task = this.tasks.get(id)
    assert.ok(task, `task ${id} is missing`)
    return task
  }

  incident(id: string): WorkIncidentView {
    const incident = this.incidents.get(id)
    assert.ok(incident, `incident ${id} is missing`)
    return incident
  }

  async listTasks(): Promise<WorkTaskView[]> {
    return [...this.tasks.values()]
  }

  async getTask(id: string): Promise<WorkTaskView | undefined> {
    return this.tasks.get(id)
  }

  async updateTask(
    id: string,
    patch: { requestIds?: string[]; commits?: string[] },
    opts?: WorkWriteOptions,
  ): Promise<WorkWriteResult> {
    const task = this.tasks.get(id)
    if (!task) return { ok: false, reason: "not-found" }
    if (opts?.sessionId && task.claim && task.claim.sessionId !== opts.sessionId && leaseAlive(task.claim)) {
      return { ok: false, reason: "fenced" }
    }
    const next: WorkTaskView = { ...task, ...patch }
    this.tasks.set(id, next)
    return { ok: true, value: next }
  }

  async renewLease(params: {
    taskId: string
    sessionId: string
    leaseMs?: number
    now?: Date
  }): Promise<WorkWriteResult> {
    const task = this.tasks.get(params.taskId)
    if (!task?.claim) return { ok: false, reason: "expired" }
    if (task.claim.sessionId !== params.sessionId) return { ok: false, reason: "fenced" }
    const nowMs = (params.now ?? new Date()).getTime()
    const next: WorkTaskView = {
      ...task,
      claim: {
        ...task.claim,
        leaseExpiresAt: new Date(nowMs + (params.leaseMs ?? LEASE_MS)).toISOString(),
      },
    }
    this.tasks.set(params.taskId, next)
    return { ok: true, value: next }
  }

  async getIncident(id: string): Promise<WorkIncidentView | undefined> {
    return this.incidents.get(id)
  }

  async updateIncident(
    id: string,
    patch: { requestIds?: string[]; commits?: string[] },
    _opts?: WorkWriteOptions,
  ): Promise<WorkWriteResult> {
    const incident = this.incidents.get(id)
    if (!incident) return { ok: false, reason: "not-found" }
    const next: WorkIncidentView = { ...incident, ...patch }
    this.incidents.set(id, next)
    return { ok: true, value: next }
  }
}

/** Whether the lease of a claim is still running. */
function leaseAlive(claim: { leaseExpiresAt: string }): boolean {
  const expiry = Date.parse(claim.leaseExpiresAt)
  if (Number.isNaN(expiry)) return false
  return expiry > Date.now()
}

/** A task claimed by a session, with a lease that runs out in a minute. */
function claimedTask(
  id: string,
  session: string,
  options: { requirements?: RequirementRefs[]; verification?: Array<{ check: string; status: string }> } = {},
): WorkTaskView {
  return {
    id,
    title: `Task ${id}`,
    status: "ongoing",
    project: "rattorney",
    ...(options.requirements ? { requirements: options.requirements } : {}),
    ...(options.verification ? { verification: options.verification } : {}),
    claim: {
      sessionId: session,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attempt: 1,
    },
    requestIds: [],
    commits: [],
  }
}

test("an explicit task and incident are stored on the reading and back-linked", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(claimedTask("task:a", "ses_1"))
  work.addIncident({ id: "inc:a", status: "open", requestIds: [], commits: [] })
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Wire the request to the task." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [
      {
        title: "Wire it",
        "requested-action": "link the request",
        "expected-result": "request is linked",
        taskId: "task:a",
        incidentId: "inc:a",
      },
    ],
  })
  assert.equal(read.ok, true)

  const request = read.record!.requests[0]
  assert.equal(request.reading?.taskId, "task:a")
  assert.equal(request.reading?.incidentId, "inc:a")
  // Named by the agent: nothing was inherited, so nothing is flagged.
  assert.equal(request.reading?.inherited, undefined)

  assert.deepEqual(work.task("task:a").requestIds, [request.id])
  assert.deepEqual(work.incident("inc:a").requestIds, [request.id])
})

test("a single active claim is inherited together with the omitted requirements", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(
    claimedTask("task:a", "ses_1", { requirements: [{ project: "rattorney", srqs: ["SRQ-RAT-013"] }] }),
  )
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work of the claimed task." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Do it", "requested-action": "work on the task", "expected-result": "task work done" }],
  })
  assert.equal(read.ok, true)

  const request = read.record!.requests[0]
  assert.equal(request.reading?.taskId, "task:a")
  assert.deepEqual(request.reading?.requirements, [{ project: "rattorney", srqs: ["SRQ-RAT-013"] }])
  // Every inherited field carries its flag - a silent default would be a guess.
  assert.deepEqual(request.reading?.inherited, { taskId: true, requirements: true })
})

test("explicit requirements survive, and only the task id is flagged as inherited", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(
    claimedTask("task:a", "ses_1", { requirements: [{ project: "rattorney", srqs: ["SRQ-RAT-013"] }] }),
  )
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work of the claimed task." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [
      {
        title: "Do it",
        "requested-action": "work on the task",
        "expected-result": "task work done",
        requirements: ["UC-BRD-003"],
      },
    ],
  })
  assert.equal(read.ok, true)

  const request = read.record!.requests[0]
  assert.equal(request.reading?.taskId, "task:a")
  // The requirements of the agent win over the ones of the task.
  assert.deepEqual(request.reading?.requirements, [{ project: "board", ucs: ["UC-BRD-003"] }])
  assert.deepEqual(request.reading?.inherited, { taskId: true })
})

test("taskId null opts out of the inheritance even with one active claim", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(claimedTask("task:a", "ses_1"))
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "A quick detour." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Detour", "requested-action": "answer off-task", "expected-result": "detour answered", taskId: null }],
  })
  assert.equal(read.ok, true)

  const request = read.record!.requests[0]
  assert.equal(request.reading?.taskId, undefined)
  assert.equal(request.reading?.inherited, undefined)
  // Nothing is back-linked: the request belongs to no task.
  assert.deepEqual(work.task("task:a").requestIds, [])
})

test("two active claims are never guessed - the request stays without a task", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(claimedTask("task:a", "ses_1"))
  work.addTask(claimedTask("task:b", "ses_1"))
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Do it", "requested-action": "work on a task", "expected-result": "task work done" }],
  })
  assert.equal(read.ok, true)

  const request = read.record!.requests[0]
  assert.equal(request.reading?.taskId, undefined)
  assert.equal(request.reading?.inherited, undefined)
})

test("reading and validating a request keep the lease of the claimed task alive", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(claimedTask("task:a", "ses_1"))
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work of the claimed task." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Do it", "requested-action": "work on the task", "expected-result": "task work done" }],
  })
  assert.equal(read.ok, true)

  // The heartbeat pushes the lease into the future.
  const afterRead = Date.parse(work.task("task:a").claim!.leaseExpiresAt)
  assert.ok(afterRead > Date.now() + LEASE_MS - 5000, "the reading did not renew the lease")

  // Shrink the lease, so that the renewal is visible even within the same millisecond.
  const shrunk = new Date(Date.now() + 1000).toISOString()
  work.task("task:a").claim!.leaseExpiresAt = shrunk

  const validated = await engine.recordValidation({
    session: "ses_1",
    requestId: read.raisedIds![0],
    verdict: "completed",
    evidence: "npm test passes",
  })
  assert.equal(validated.ok, true)
  assert.ok(
    Date.parse(work.task("task:a").claim!.leaseExpiresAt) > Date.parse(shrunk),
    "the validation did not renew the lease",
  )
  // The task reports its checklist, and stays open.
  assert.match(validated.message, /Task task:a:/)
  assert.equal(work.task("task:a").status, "ongoing")
})

test("a commit is appended to the task without closing it", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(claimedTask("task:a", "ses_1"))
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work of the claimed task." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Do it", "requested-action": "work on the task", "expected-result": "task work done", taskId: "task:a" }],
  })
  assert.equal(read.ok, true)
  const requestId = read.raisedIds![0]

  await engine.recordValidation({
    session: "ses_1",
    requestId,
    verdict: "completed",
    evidence: "npm test passes",
  })

  const concluded = await engine.concludeByCommit({ requestId, sessionId: "ses_1", commitSha: "abc1234" })
  assert.equal(concluded, true)
  assert.deepEqual(work.task("task:a").commits, ["abc1234"])
  // The commit is a fact about the work - it does not close the task.
  assert.equal(work.task("task:a").status, "ongoing")

  // A second conclusion of the same commit does not repeat it.
  await engine.concludeByCommit({ requestId, sessionId: "ses_1", commitSha: "abc1234" })
  assert.deepEqual(work.task("task:a").commits, ["abc1234"])
})

test("the commit of a request that waits for judgement lands on the task and decides nothing (D13)", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.addTask(claimedTask("task:a", "ses_1"))
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work of the claimed task." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Do it", "requested-action": "work on the task", "expected-result": "task work done", taskId: "task:a" }],
  })
  const requestId = read.raisedIds![0]

  await engine.recordValidation({
    session: "ses_1",
    requestId,
    verdict: "judgement-needed",
    evidence: "the judgement of Simon is missing",
  })

  const concluded = await engine.concludeByCommit({ requestId, sessionId: "ses_1", commitSha: "abc1234" })
  assert.equal(concluded, false, "the commit of the agent is not the decision of Simon")
  // The commit is a fact about the work: it is appended to the task, nothing is closed.
  assert.deepEqual(work.task("task:a").commits, ["abc1234"])
  assert.equal(work.task("task:a").status, "ongoing")

  const records = await engine.viewSession("ses_1")
  assert.equal(records[0].requests[0].decision, undefined)
})

test("an unknown task does not break the reading", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  const engine = new RequestContractEngine(store, work)

  await engine.recordPrompt({ session: "ses_1", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_1",
    requests: [{ title: "Do it", "requested-action": "work on a task", "expected-result": "task work done", taskId: "task:ghost" }],
  })
  assert.equal(read.ok, true)
  assert.equal(read.record!.requests[0].reading?.taskId, "task:ghost")
})
