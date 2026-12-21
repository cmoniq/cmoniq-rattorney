import { MemoryStore, SqliteStore } from "../src/index.js"
import { storeContract } from "./store-test-contract.js"

/**
 * The store contract, proved against every store of the seam.
 *
 * The in-memory store is the reference: the tests of the whole package run on it. The local
 * SQLite store is the store of the workstation, so it answers the same contract - a caller
 * that holds a store does not know which one it holds.
 *
 * Proves TST-RAT-150 — the system requirements whose proof this suite carries.
 */

storeContract("the in-memory store", () => new MemoryStore())

// The contract runs against the database of the process: the file of the machine is proved
// by `sqlite-store.test.ts`, and a file per check would leave one file behind per check.
storeContract("the local SQLite store", () => new SqliteStore({ path: ":memory:" }))
