import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { buildInstruction, loadCharter, phaseInstruction } from "../src/index.js"

/**
 * The instruction that the adapter injects.
 *
 * The rules of the request contract live in the charter and nowhere else (D18): the adapter
 * gives the agent every rule of the charter in use, in both phases and in full (SRQ-RAT-037),
 * and adds the interface - the tools and the arguments they take - but no rule of its own
 * (SRQ-RAT-036).
 */

test("the instruction of both phases carries every rule of the charter in use", () => {
  const charter = loadCharter()
  for (const phase of ["request", "clarification"] as const) {
    const text = buildInstruction(phase, "msg:1", charter)
    for (const clause of charter.clauses) {
      if (clause.enabled === false) continue
      assert.ok(text.includes(clause.text), `phase=${phase} clause=${clause.id} is missing`)
    }
  }
})

test("the rules of the contract are in the instruction of both phases, because the charter carries them", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-instr-reqcoon-"))
  const registryPath = join(dir, "cmoniq-tools.json")
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } },
  })
  const charter = loadCharter({ ...process.env, CMONIQ_TOOLS_FILE: registryPath })
  for (const phase of ["request", "clarification"] as const) {
    const text = buildInstruction(phase, "msg:1", charter)
    assert.match(text, /one "requests\[\]" entry per distinct task or deliverable/i, `phase=${phase}`)
    assert.match(text, /never merge two tasks with "then" or "and also"/, `phase=${phase}`)
    assert.match(text, /"title" \(<= 65 chars\)/, `phase=${phase}`)
    assert.match(text, /reqcoon search/, `phase=${phase}`)
    assert.match(text, /"continues": "<id of the request it continues>"/, `phase=${phase}`)
    assert.match(text, /concluded "superseded" in "decisions"/, `phase=${phase}`)
    assert.match(text, /the reading of the newest request is the one the work is aligned against/i, `phase=${phase}`)
    assert.match(text, /the record waits in the state "question"/i, `phase=${phase}`)
    assert.match(text, /a further round is possible/, `phase=${phase}`)
  }
})

test("the adapter adds the interface and the moment, and no rule of its own", () => {
  const charter = loadCharter()
  const instruction = buildInstruction("request", "msg:1", charter)
  const own = phaseInstruction("request", "msg:1")
  // The ATTENTION banner is at the head of both instructions.
  assert.ok(instruction.includes("[rattorney:reading:msg:1] ATTENTION"))
  assert.ok(own.includes("[rattorney:reading:msg:1] ATTENTION"))
  // Every line of the adapter's own text names a tool - the interface, not a rule.
  for (const line of own.split("\n")) {
    if (!line.startsWith("- ")) continue
    assert.match(line, /^- "(read_request|clarify_request|validate_request|list_session_requests)/)
  }
  // And no clause of the charter is written a second time by the adapter.
  for (const clause of charter.clauses) {
    if (clause.enabled === false) continue
    assert.ok(!own.includes(clause.text), `the adapter repeats the clause ${clause.id}`)
  }
})

test("the instruction of a phase names read_request", () => {
  for (const phase of ["request", "clarification"] as const) {
    const text = phaseInstruction(phase, "msg:1")
    assert.match(text, /\[rattorney:reading:msg:1\] ATTENTION/, `phase=${phase}`)
    assert.match(text, /optional "requirements": \["SRQ-RAT-140", "UC-RAT-001"\]/, `phase=${phase}`)
    assert.match(text, /"ambiguity": \{"text", "verdict": "blocking" \| "unimportant"\}/, `phase=${phase}`)
  }
})
