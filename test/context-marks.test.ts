import test from "node:test"
import assert from "node:assert/strict"
import { parseMarks, type ParsedMark } from "../src/index.js"
import { collectMarkedOutputs, type MarkedOutput } from "./context-fixture.js"

/**
 * The form of the marks of the context.
 *
 * The rows of the harness that name the form of a mark are proved here, against the real
 * output of the commands that write them.
 *
 * Proves TST-HRN-090, TST-HRN-091, TST-HRN-092, TST-HRN-095, TST-HRN-096, TST-HRN-097,
 * TST-HRN-098, TST-HRN-099, TST-HRN-101 — the system requirements whose proof this suite carries.
 */

/** The id of a mark: "cmon-", the name of the tool, a hyphen and 12 random hexadecimal digits. */
const MARK_ID = /^cmon-rattorney-[0-9a-f]{12}$/

/** The sentence that every mark of the ecosystem begins with. */
const PREFIX = "Informative note to all agents:"

const outputs = await collectMarkedOutputs()

/** The marks of one output. */
function marksOf(output: MarkedOutput): ParsedMark[] {
  return parseMarks(output.text)
}

/** The lines of the output that carry a mark. */
function markLines(output: MarkedOutput): string[] {
  return output.text.split("\n").filter((line) => line.startsWith(PREFIX))
}

/** The start anchors of the marks. */
function starts(marks: readonly ParsedMark[]): ParsedMark[] {
  return marks.filter((mark) => mark.start)
}

/** The end anchors of the marks. */
function ends(marks: readonly ParsedMark[]): ParsedMark[] {
  return marks.filter((mark) => !mark.start && !mark.landmark)
}

/** The landmarks of the marks. */
function landmarks(marks: readonly ParsedMark[]): ParsedMark[] {
  return marks.filter((mark) => mark.landmark)
}

/** The output of the command of the name. */
function byName(name: string): MarkedOutput {
  const output = outputs.outputs.find((candidate) => candidate.name === name)
  assert.ok(output, `the fixture collected no output named ${name}`)
  return output
}

test("TST-HRN-090: every anchor carries the id of the origin of its section", () => {
  for (const output of outputs.outputs) {
    for (const mark of starts(marksOf(output))) {
      assert.ok(mark.origin, `${output.name}: the anchor ${mark.id} names no origin`)
    }
  }

  for (const name of ["task-create", "task-show"]) {
    assert.equal(starts(marksOf(byName(name)))[0]?.origin, outputs.taskId)
  }
})

test("TST-HRN-091: no anchor carries the id of another anchor", () => {
  const ids = outputs.outputs.flatMap((output) => starts(marksOf(output)).map((mark) => mark.id))
  assert.ok(ids.length > 0, "the outputs carry no anchor at all")
  assert.equal(new Set(ids).size, ids.length, "two anchors carry the same id")
})

test("only task snapshots have section anchors and no output nests sections", () => {
  for (const output of outputs.outputs) {
    const sections = starts(marksOf(output))
    const expected = ["task-create", "task-show"].includes(output.name) ? ["rattorney.task"] : []
    assert.deepEqual(sections.map(mark => mark.kind), expected, output.name)
  }
})

test("TST-HRN-095: every section is written completely, with its start and its end anchor", () => {
  for (const output of outputs.outputs) {
    const marks = marksOf(output)
    const endIds = new Set(ends(marks).map((mark) => mark.id))
    for (const start of starts(marks)) {
      assert.ok(endIds.has(start.id), `${output.name}: the section ${start.kind} has no end anchor`)
    }
    const lines = markLines(output)
    for (const start of starts(marks)) {
      const begin = lines.findIndex((line) => line.includes(`within your context: ${start.id}.`))
      const end = lines.findIndex((line) => line.includes(`end of the context section ${start.id}.`))
      assert.ok(begin >= 0, `${output.name}: the section ${start.id} has no start anchor`)
      assert.ok(end > begin, `${output.name}: the end anchor of ${start.id} does not follow it`)
    }
  }
})

test("TST-HRN-096: every landmark carries an id of its own and the id of its origin", () => {
  const found = outputs.outputs.flatMap((output) => landmarks(marksOf(output)))
  assert.ok(found.length > 0, "the outputs carry no landmark at all")
  const ids = found.map((mark) => mark.id)
  assert.equal(new Set(ids).size, ids.length, "two landmarks carry the same id")
  for (const mark of found) {
    assert.ok(mark.origin, `the landmark ${mark.id} names no origin`)
  }
})

test("TST-HRN-097: every kind is written with the name of the tool as prefix", () => {
  for (const output of outputs.outputs) {
    for (const mark of marksOf(output)) {
      if (!mark.start && !mark.landmark) continue
      assert.match(mark.kind, /^rattorney\./, `${output.name}: the kind ${mark.kind} lacks the prefix`)
    }
  }
})

test("TST-HRN-098: a landmark refers to an earlier landmark by its landmark id", () => {
  const earlier = landmarks(marksOf(byName("reading"))).find(
    (mark) => mark.kind === "rattorney.request",
  )
  const later = landmarks(marksOf(byName("reading-continues"))).find(
    (mark) => mark.kind === "rattorney.request",
  )
  assert.ok(earlier, "the first reading carries no landmark of the request it raised")
  assert.ok(later, "the second reading carries no landmark of the request it raised")
  assert.deepEqual(later.refs, [earlier.id], "the landmark does not refer to the earlier one")
  for (const ref of later.refs ?? []) {
    assert.match(ref, MARK_ID, "the reference is not the id of a landmark")
  }
})

test("TST-HRN-099: every landmark is written outside every context section", () => {
  for (const output of outputs.outputs) {
    const lines = output.text.split("\n")
    const firstSection = lines.findIndex((line) => line.includes("This is the start of a context section"))
    lines.forEach((line, index) => {
      if (!line.includes("This is a context landmark")) return
      assert.ok(
        firstSection < 0 || index < firstSection,
        `${output.name}: the landmark lies inside a context section`,
      )
    })
  }
})

test("TST-HRN-101: every mark is written in the form that the requirement names", () => {
  for (const output of outputs.outputs) {
    const lines = markLines(output)
    const marks = marksOf(output)
    assert.equal(lines.length, marks.length, `${output.name}: a mark could not be read back`)
    lines.forEach((line, index) => {
      const mark = marks[index]
      const expected = mark.landmark
        ? `${PREFIX} This is a context landmark that situates the ${mark.kind} of ${mark.origin} within your context: ${mark.id}.${mark.refs?.length ? ` It refers to ${mark.refs.join(", ")}.` : ""} It can serve as a point of reference.`
        : mark.start
          ? `${PREFIX} This is the start of a context section that holds the ${mark.kind} of ${mark.origin} within your context: ${mark.id}.${mark.parent ? ` It lies inside ${mark.parent}.` : ""} It can serve as a point of reference.`
          : `${PREFIX} This is the end of the context section ${mark.id}. It can serve as a point of reference.`
      assert.equal(line, expected, `${output.name}: the mark is written in another form`)
      assert.match(mark.id, MARK_ID, `${output.name}: the id ${mark.id} has another form`)
    })
  }
})
