import test from "node:test"
import assert from "node:assert/strict"
import { CachedRemoteStore, MemoryStore, RemoteHttpStore } from "../src/index.js"
import { AT, SESSION, SERVICE_TOKEN, portOf, scratchDir, startBoard } from "./offline-fixtures.js"

/**
 * The outage of the board is told twice - when it begins and when it ends - however many
 * runs meet it: every client of the machine shares the mark of the outage in the cache.
 */

/** A client of the board that writes down what it hears of an outage. */
function listeningClient(url: string, cacheDir: string, clock: { value: number }, heard: string[]): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    checkoutKey: "checkout-outage-test",
    sessionId: SESSION,
    now: () => new Date(clock.value),
    outage: {
      started: (since) => heard.push(`started ${since}`),
      ended: (since) => heard.push(`ended ${since}`),
    },
  })
}

test("an outage is told once when it begins and once when it ends, across two clients", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.parse(AT) }
  const heard: string[] = []

  const first = listeningClient(server.url, cacheDir, clock, heard)
  assert.equal((await first.health()).ok, true)
  assert.deepEqual(heard, [], "a board that answers is no outage")

  await server.close()
  const degradedHealth = await first.health()
  assert.equal(degradedHealth.offline?.enabled, true)
  assert.equal(degradedHealth.offline?.degraded, true)
  assert.equal(degradedHealth.offline?.pendingWrites, 0)
  assert.equal(degradedHealth.offline?.parkedConflicts, 0)
  assert.equal(degradedHealth.offline?.cacheDir, cacheDir)
  assert.ok(
    degradedHealth.offline?.snapshotAgeSeconds === undefined ||
      typeof degradedHealth.offline?.snapshotAgeSeconds === "number",
  )
  const second = listeningClient(server.url, cacheDir, clock, heard)
  await second.health()
  assert.deepEqual(heard, [`started ${AT}`], "the second client meets the outage the first one told")

  const back = await startBoard(board, port)
  t.after(() => back.close())
  // The latch keeps a client away from the board for half a minute after the outage.
  clock.value += 31_000
  const recoveredHealth = await second.health()
  assert.equal(recoveredHealth.ok, true)
  assert.equal(recoveredHealth.offline?.enabled, true)
  assert.equal(recoveredHealth.offline?.degraded, false)
  await first.health()
  assert.deepEqual(heard, [`started ${AT}`, `ended ${AT}`])
})
