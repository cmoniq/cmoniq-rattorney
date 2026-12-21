import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CLI_SRQ_MAP, ROUTE_SRQ_MAP, srqsForCliCommand, srqsForRoute } from "../src/reqflect-map.js"

/**
 * Proves TST-RAT-004 — the system requirements whose proof this suite carries.
 */

const PROJECT_ROOT = join(import.meta.dirname, "..", "..")

test("the declarations name the rows of rattorney and nothing else", () => {
  const spec = readFileSync(join(PROJECT_ROOT, ".specify", "system-requirements", "rattorney.md"), "utf8")
  const ids = [...Object.values(CLI_SRQ_MAP), ...Object.values(ROUTE_SRQ_MAP)].flat()
  assert.ok(ids.length > 0, "the declarations name rows")
  for (const id of ids) {
    assert.ok(spec.includes(`| ${id} |`), `${id} is a row of the spec of rattorney`)
  }
})

test("the declarations are static: they import nothing", () => {
  const source = readFileSync(join(PROJECT_ROOT, "src", "reqflect-map.ts"), "utf8")
  assert.equal(/^\s*import\s/m.test(source), false, "the declarations import nothing")
  assert.equal(source.includes("reqflect-runtime"), false, "the declarations do not reach the module of reqflect")
})

test("the rows of a command are found by the command itself", () => {
  assert.deepEqual(srqsForCliCommand("task list"), ["SRQ-RAT-014"])
  assert.deepEqual(srqsForCliCommand("task ready"), ["SRQ-RAT-010"])
  assert.deepEqual(srqsForCliCommand("task create"), ["SRQ-RAT-003", "SRQ-RAT-010", "SRQ-RAT-043"])
  assert.deepEqual(srqsForCliCommand("request status"), ["SRQ-RAT-002"])
  assert.deepEqual(srqsForCliCommand("store health"), ["SRQ-RAT-134", "SRQ-RAT-003"])
  assert.deepEqual(srqsForCliCommand("sync"), ["SRQ-RAT-130"])
  assert.deepEqual(srqsForCliCommand("conflict list"), ["SRQ-RAT-131"])
  assert.deepEqual(srqsForCliCommand("nothing"), [])
})

test("the rows of a route are found by the route itself", () => {
  assert.deepEqual(srqsForRoute("/health"), ["SRQ-RAT-003", "SRQ-RAT-134"])
  assert.deepEqual(srqsForRoute("/health/store"), ["SRQ-RAT-003", "SRQ-RAT-134"])
  assert.deepEqual(srqsForRoute("/read/ongoing"), ["SRQ-RAT-003"])
  assert.deepEqual(srqsForRoute("/mcp"), ["SRQ-RAT-004", "SRQ-RAT-003"])
  // The wildcard of a route governs every route below it.
  assert.deepEqual(srqsForRoute("/store/listTasks"), ["SRQ-RAT-003"])
  assert.deepEqual(srqsForRoute("/nothing"), [])
})
