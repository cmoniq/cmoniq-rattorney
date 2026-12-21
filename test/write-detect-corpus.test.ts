import test from "node:test"
import assert from "node:assert/strict"
import { commandChangesSomething } from "../src/core/write-detect.js"
import { REFUSED_REAL_WRITES, WRITE_DETECT_CORPUS } from "./write-detect-fixture.js"

/**
 * The corpus of the refused commands, judged as it is labelled.
 *
 * Proves TST-RAT-002 — the row that says the gate blocks every write it detects: a command
 * that the corpus holds as a read must not be blocked, and one that it holds as a write must.
 */
test("every command of the corpus is judged as it is labelled", () => {
  for (const { command, expect } of WRITE_DETECT_CORPUS) {
    assert.equal(commandChangesSomething(command), expect === "write", command)
  }
})

test("the corpus holds about forty commands", () => {
  assert.ok(WRITE_DETECT_CORPUS.length >= 40, `${WRITE_DETECT_CORPUS.length} commands`)
})

test("every real write of the refusals is in the corpus and is still refused", () => {
  const corpus = WRITE_DETECT_CORPUS.map((entry) => entry.command)
  for (const command of REFUSED_REAL_WRITES) {
    assert.ok(corpus.includes(command), command)
    assert.equal(commandChangesSomething(command), true, command)
  }
})

test("revision filters inspect branches while edits still require a request", () => {
  for (const command of ["git branch --no-merged main --sort=-committerdate --format='%(refname:short) %(subject)'",
    "git branch --contains HEAD", "rattorney config show --json"]) {
    assert.equal(commandChangesSomething(command), false, command)
  }
  for (const command of ["git branch topic", "git branch -r -d origin/topic", "git branch --move old new",
    "git branch --no-merged main && git branch topic", "rattorney config set store.backend local"]) {
    assert.equal(commandChangesSomething(command), true, command)
  }
})
