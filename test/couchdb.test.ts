import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import {
  CouchDBStore,
  RECORD_SCHEMA_VERSION,
  RequestContractEngine,
  STATE_ACCEPTED,
  STATE_REPORTED,
  SchemaVersionError,
  StoreUnavailableError,
} from "../src/index.js"
import { startCouchdbFixture, type CouchdbFixture } from "./couchdb-fixture.js"

const suffix = randomBytes(4).toString("hex")
const requestsDb = `rattorney_test_req_${suffix}`
const approvalsDb = `rattorney_test_app_${suffix}`
// The task and incident databases get their own test names: the cleanup drops them, and the
// production databases must survive a test run.
const tasksDb = `rattorney_test_tasks_${suffix}`
const incidentsDb = `rattorney_test_incidents_${suffix}`
const memoriesDb = `rattorney_test_memories_${suffix}`

/**
 * The database the integration test runs against.
 *
 * The test brings its own container: the workstation's own database was retired with the
 * cutover to the board, and a test must never write into a store that carries records.
 * Proves TST-RAT-003 — the system requirements whose proof this suite carries.
 */
let fixture: CouchdbFixture | undefined

before(async () => {
  fixture = await startCouchdbFixture()
})

after(() => {
  fixture?.stop()
})

function makeStore(): CouchDBStore {
  if (!fixture) throw new Error("the CouchDB fixture is not running")
  return new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb,
    approvalsDb,
    tasksDb,
    incidentsDb,
    memoriesDb,
    timeoutMs: 5000,
  })
}

test("CouchDBStore throws StoreUnavailableError when endpoint is unreachable (D14 foundation)", async () => {
  const down = new CouchDBStore({
    url: "http://127.0.0.1:19999",
    requestsDb: "none_req",
    approvalsDb: "none_app",
    timeoutMs: 500,
  })
  const health = await down.health()
  assert.equal(health.ok, false)
  await assert.rejects(() => down.getApprovalToken("/repo"), StoreUnavailableError)
})

test("CouchDBStore full persistence, MVCC update, Mango lookup, approval ledger, and schema guard", async (t) => {
  if (!fixture) {
    t.skip("docker is not available - the test brings its own CouchDB")
    return
  }
  const store = makeStore()

  t.after(async () => {
    await store.destroyDatabases()
  })

  // Idempotent init + healthy check.
  await store.init()
  await store.init()
  const health = await store.health()
  assert.equal(health.ok, true)

  // Write via one store instance, read/update via a second instance (multi-process parity).
  const engineA = new RequestContractEngine(store)
  const storeB = makeStore()
  const engineB = new RequestContractEngine(storeB)

  const msg = await engineA.recordPrompt({ session: "ses_couch", prompt: "Verify CouchDB store.", repo: "/repo/a" })
  const read = await engineB.recordReading({
    session: "ses_couch",
    facts: "CouchDB is local.",
    mood: [{ target: "store", sentiment: "confident" }],
    requests: [{ "requested-action": "verify store", "expected-result": "docs persist in CouchDB" }],
  })
  assert.equal(read.ok, true)
  const reqId = read.raisedIds![0]

  // Mango $elemMatch lookup finds the message by request id.
  const byReq = await storeB.findMessageByRequestId(reqId)
  assert.equal(byReq?.id, msg.id)

  await engineA.recordWrittenPaths("ses_couch", ["src/store/couchdb.ts"])
  await engineB.recordValidation({
    session: "ses_couch",
    requestId: reqId,
    verdict: "completed",
    expectedResult: "docs persist in CouchDB",
    evidence: "integration test passed",
  })
  const reported = await engineA.recordResponse({ session: "ses_couch", response: "Verified." })
  assert.equal(reported?.state, STATE_REPORTED)

  // Approval token + ledger + commit conclusion bridge.
  await storeAOrBTokenCheck(store, storeB, "/repo/a", reqId)
  const concluded = await engineB.concludeByCommit({ requestId: reqId, sessionId: "ses_couch", commitSha: "deadbeef" })
  assert.equal(concluded, true)
  const reloaded = await store.getMessage(msg.id)
  assert.equal(reloaded?.value.state, STATE_ACCEPTED)

  // Schema version guard refuses a newer schemaVersion document.
  await assert.rejects(
    () =>
      store.putMessage({
        ...reloaded!.value,
        id: "msg:future:ses",
        schemaVersion: RECORD_SCHEMA_VERSION + 1,
      }),
    SchemaVersionError,
  )
})

async function storeAOrBTokenCheck(storeA: CouchDBStore, storeB: CouchDBStore, repo: string, requestId: string) {
  await storeA.putApprovalToken({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "approval-token",
    repo,
    tree: "tree123",
    paths: ["src/store/couchdb.ts"],
    requestId,
    sessionId: "ses_couch",
    createdAt: new Date().toISOString(),
  })
  const tok = await storeB.getApprovalToken(repo)
  assert.equal(tok?.tree, "tree123")
  assert.equal(tok?.requestId, requestId)

  await storeB.deleteApprovalToken(repo)
  assert.equal(await storeA.getApprovalToken(repo), undefined)

  await storeA.recordApprovedCommit({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "commit-ledger",
    repo,
    sha: "deadbeef",
    tree: "tree123",
    requestId,
    sessionId: "ses_couch",
    approvedAt: new Date().toISOString(),
  })
  assert.equal(await storeB.isCommitApproved(repo, "deadbeef"), true)
  assert.equal(await storeB.isCommitApproved(repo, "00000000"), false)
}
