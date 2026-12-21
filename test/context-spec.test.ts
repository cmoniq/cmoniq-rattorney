import test from "node:test"
import assert from "node:assert/strict"
import { parseMarks, type ParsedMark } from "../src/index.js"
import {
  collectMarkedOutputs,
  readContextSpec,
  type MarkedOutput,
} from "./context-fixture.js"

/**
 * The marks of the context follow the context specification of this project.
 *
 * The page `.specify/context.md` is the truth: the test reads it and checks every entry of it
 * against the real output of the commands that write the marks, and it refuses an output that
 * carries a kind the page does not name.
 *
 * Proves TST-HRN-100 — the system requirement whose proof this suite carries.
 */

const outputs = await collectMarkedOutputs()
const spec = readContextSpec()

/** The marks of one output. */
function marksOf(output: MarkedOutput): ParsedMark[] {
  return parseMarks(output.text)
}

/** The start anchors of the marks. */
function starts(marks: readonly ParsedMark[]): ParsedMark[] {
  return marks.filter((mark) => mark.start)
}

/** The landmarks of the marks. */
function landmarks(marks: readonly ParsedMark[]): ParsedMark[] {
  return marks.filter((mark) => mark.landmark)
}

/** Every start anchor of the name of the kind, in every output. */
function anchorsOfKind(kind: string): { output: MarkedOutput; mark: ParsedMark }[] {
  const found: { output: MarkedOutput; mark: ParsedMark }[] = []
  for (const output of outputs.outputs) {
    for (const mark of starts(marksOf(output))) {
      if (mark.kind === kind) found.push({ output, mark })
    }
  }
  return found
}

/** Every landmark of the name of the kind, in every output. */
function landmarksOfKind(kind: string): { output: MarkedOutput; mark: ParsedMark }[] {
  const found: { output: MarkedOutput; mark: ParsedMark }[] = []
  for (const output of outputs.outputs) {
    for (const mark of landmarks(marksOf(output))) {
      if (mark.kind === kind) found.push({ output, mark })
    }
  }
  return found
}

/** The id of a request of the output - the ids of the requests end in the number of the request. */
const REQUEST_ID = /_r\d+$/

test("TST-HRN-100: every entry of the context specification is written by the real output", async (t) => {
  await t.test("only the task section is specified and it names the task", () => {
    assert.deepEqual(spec.sections.map(row => row.kind), ["rattorney.task"])
    for (const row of spec.sections) {
      assert.equal(row.origin, "the task")
      const found = anchorsOfKind(row.kind)
      assert.ok(found.length > 0)
      for (const { mark } of found) assert.equal(mark.origin, outputs.taskId)
    }
  })

  await t.test("every landmark of the page is written, at the place of the page", () => {
    assert.ok(spec.landmarks.length > 0, "the page names no landmark")
    for (const row of spec.landmarks) {
      const found = landmarksOfKind(row.kind)
      assert.ok(found.length > 0, `the page names the landmark ${row.kind}, but no output writes it`)
      if (row.place.includes("of the hook `post-commit`")) {
        assert.ok(
          found.some(({ output }) => output.name === "post-commit"),
          `the page places the landmark ${row.kind} in the output of the hook post-commit, but that output does not write it`,
        )
      }
      for (const { output } of found) {
        // The marks of the output are read once, so that the place of a landmark is the place
        // of the mark in the text and not the place of a copy of it.
        const marks = marksOf(output)
        for (const [index, mark] of marks.entries()) {
          if (!mark.landmark || mark.kind !== row.kind) continue
          const origin = mark.origin
          assert.ok(origin, `${output.name}: the landmark ${row.kind} names no origin`)
          if (row.origin === "the message") {
            assert.match(origin, /^msg:/, `${output.name}: the origin of ${row.kind} is no message`)
          } else if (row.origin === "the request") {
            assert.match(origin, REQUEST_ID, `${output.name}: the origin of ${row.kind} is no request`)
          } else {
            assert.fail(`the page names an origin that the test does not know: ${row.origin}`)
          }
          if (row.place.includes("after the landmark of the message")) {
            const message = marks.find(
              (candidate) => candidate.landmark && candidate.kind === "rattorney.message",
            )
            if (message) {
              assert.ok(
                index > marks.indexOf(message),
                `${output.name}: the landmark ${row.kind} does not follow the message`,
              )
            }
          }
          if (row.place.includes("after the landmarks of the decisions")) {
            const decisions = marks.filter(
              (candidate) => candidate.landmark && candidate.kind === "rattorney.decision",
            )
            for (const decision of decisions) {
              assert.ok(
                index > marks.indexOf(decision),
                `${output.name}: the landmark ${row.kind} does not follow the decisions`,
              )
            }
          }
          if (row.place.includes("first in the output of the rattorney reading")) {
            assert.ok(output.name.startsWith("reading"), `${output.name}: the landmark lies in another output`)
            assert.equal(index, 0, `${output.name}: the landmark ${row.kind} is not the first mark`)
          } else if (row.place.includes("first in the output of `request close`")) {
            const firstIn = row.place.includes("of the hook `post-commit`")
              ? ["request-close", "post-commit"]
              : ["request-close"]
            if (firstIn.includes(output.name)) {
              assert.equal(index, 0, `${output.name}: the landmark ${row.kind} is not the first mark`)
            }
          } else if (row.place.startsWith("first in the output")) {
            assert.equal(index, 0, `${output.name}: the landmark ${row.kind} is not the first mark`)
          }
          if (row.refersTo !== "–") {
            // The landmark refers to the landmark of the kind of the request that it continues.
            // A request that continues nothing refers to nothing.
            const ids = new Set(
              landmarksOfKind("rattorney.request").map((entry) => entry.mark.id),
            )
            for (const ref of mark.refs ?? []) {
              assert.ok(ids.has(ref), `${output.name}: the landmark ${row.kind} refers to ${ref}, which is no landmark of a request`)
            }
            if (output.name === "reading-continues") {
              assert.ok(
                (mark.refs ?? []).length > 0,
                `${output.name}: the landmark of the continued request refers to nothing`,
              )
            }
          }
        }
      }
    }
  })

  await t.test("no output carries a kind that the page does not name", () => {
    const named = new Set<string>([
      ...spec.sections.map((row) => row.kind),
      ...spec.landmarks.map((row) => row.kind),
    ])
    for (const output of outputs.outputs) {
      for (const mark of marksOf(output)) {
        if (!mark.start && !mark.landmark) continue
        assert.ok(named.has(mark.kind), `${output.name}: the kind ${mark.kind} is not named by the page`)
      }
    }
  })
})
