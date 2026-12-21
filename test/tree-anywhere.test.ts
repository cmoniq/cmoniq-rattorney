import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RemoteHttpStore,
  runCli,
  startRattorneyHttpServer,
  type CommitLedgerEntry,
} from "../src/index.js"

/**
 * The tests of the question the ledger has to answer across repositories:
 * does the ledger hold this tree - this content - anywhere?
 *
 * The question matters for a transfer: content that was approved once has passed the
 * gates, and a repository that takes that content over does not change it.
 */

const SERVICE_TOKEN = "test-tree-token"
const OLD_REPO = "/home/dev/projects/simon_ide/.git"
const NEW_REPO = "/home/dev/projects/simon-workbench/.git"
const TREE = "8ccfcc7306e0fd55fcec5bfea2a7ac67afa495da"

/** An entry of the ledger: a commit of a repository that was approved. */
function ledgerEntry(repo: string, sha: string, tree: string): CommitLedgerEntry {
  return {
    id: `commit:${repo}:${sha}`,
    schemaVersion: 1,
    type: "commit-ledger",
    repo,
    sha,
    tree,
    requestId: "2026-12-03T09-54-34-163Z_r1",
    sessionId: "ses_tree_test",
    approvedAt: "2026-12-03T10:47:35.000Z",
  }
}

test("the ledger finds the tree of a commit of another repository", async () => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))

  // The repository-scoped question does not see the tree of the other repository.
  assert.equal(await store.isTreeApproved(OLD_REPO, TREE), true)
  assert.equal(await store.isTreeApproved(NEW_REPO, TREE), false)

  // The question without a repository sees it: the content was approved once.
  assert.equal(await store.isTreeApprovedAnywhere(TREE), true)
})

test("the ledger holds the exact tree, not a tree that looks like it", async () => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))

  // A prefix is not the tree - the content of a subtree is not the content of the tree.
  assert.equal(await store.isTreeApprovedAnywhere(TREE.slice(0, 12)), false)
  assert.equal(await store.isTreeApprovedAnywhere(`${TREE}0`), false)
  assert.equal(await store.isTreeApprovedAnywhere(""), false)
})

test("the service and the remote client carry the question across repositories", async (t) => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))
  const server = await startRattorneyHttpServer({
    store,
    token: SERVICE_TOKEN,
    host: "127.0.0.1",
    port: 0,
  })
  t.after(() => server.close())

  const client = new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN })
  assert.equal(await client.isTreeApprovedAnywhere(TREE), true)
  assert.equal(await client.isTreeApprovedAnywhere("0000000000000000000000000000000000000000"), false)
})

test("the CLI answers the question for the gate that asks it", async () => {
  const store = new MemoryStore()
  await store.recordApprovedCommit(ledgerEntry(OLD_REPO, "652050c2f200", TREE))

  // 0 = the ledger holds the tree, 1 = it does not hold it, 2 = it could not be asked.
  assert.equal(await runCli(["commit", "check-tree", "--tree", TREE], store), 0)
  assert.equal(
    await runCli(["commit", "check-tree", "--tree", "0000000000000000000000000000000000000000"], store),
    1,
  )
  assert.equal(await runCli(["commit", "check-tree"], store), 2)
})

test("the CLI refuses the question when the ledger cannot be reached", async () => {
  const store = new MemoryStore()
  const broken = Object.create(store) as MemoryStore
  broken.isTreeApprovedAnywhere = async () => {
    throw new Error("the ledger is unreachable")
  }

  // The answer "not asked" is not the answer "not held": the two have to stay apart.
  assert.equal(await runCli(["commit", "check-tree", "--tree", TREE], broken), 2)
})
