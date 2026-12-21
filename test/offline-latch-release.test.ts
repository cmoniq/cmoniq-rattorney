import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore } from "../src/index.js"
import { AT, makeClient, message, portOf, scratchDir, startBoard } from "./offline-fixtures.js"

/**
 * The incident of 2026-12-21: the board was gone for two seconds. The MCP server of a session
 * met the outage and held its latch for half a minute; a hook of the same session, a process of
 * its own, found the board again and told the end of the outage. Thirteen seconds later the MCP
 * server recorded the reading of the session in its outbox instead of on the board - the gate,
 * which reads the board, refused the next command for a missing reading, and the sync parked
 * the queued reading as a conflict.
 *
 * Every client of the machine shares the mark of the outage: once one of them has heard the board
 * again, the others talk to the board too, without waiting for their own latch to run out.
 */
test("a client whose latch holds writes to the board once another client told the end of the outage", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.parse(AT) }

  const mcpServer = makeClient(server.url, cacheDir, clock)
  assert.equal((await mcpServer.health()).ok, true)

  // The board is gone: the MCP server meets the outage and holds its latch.
  await server.close()
  assert.equal((await mcpServer.health()).offline?.degraded, true)

  // The board is back, and a hook - a client of its own - hears it first.
  const back = await startBoard(board, port)
  t.after(() => back.close())
  const hook = makeClient(back.url, cacheDir, clock)
  assert.equal((await hook.health()).ok, true)

  // Within the half minute of its latch, the MCP server records a reading.
  clock.value += 13_000
  await mcpServer.putMessage(message("msg:reading:1", "the reading of the session"))

  assert.equal((await board.getMessage("msg:reading:1"))?.value.prompt, "the reading of the session")
})
