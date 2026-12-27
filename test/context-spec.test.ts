import test from "node:test"
import assert from "node:assert/strict"
import { type ParsedMark, parseMarks } from "../src/index.js"
import { collectMarkedOutputs, type MarkedOutput, readContextSpec } from "./context-fixture.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

// --- context-spec.test.ts ---
{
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
}

// --- context-marks.test.ts ---
{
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
      const begin = lines.findIndex(
        (line) => line.startsWith(`${PREFIX} section `) && line.includes(` ${start.id}`),
      )
      const end = lines.findIndex((line) => line === `${PREFIX} end ${start.id}`)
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
    const firstSection = lines.findIndex((line) => line.startsWith(`${PREFIX} section `))
    lines.forEach((line, index) => {
      if (!line.startsWith(`${PREFIX} landmark `)) return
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
        ? `${PREFIX} landmark ${mark.kind} ${mark.origin} ${mark.id}${mark.refs?.length ? ` refs ${mark.refs.join(", ")}` : ""}`
        : mark.start
          ? `${PREFIX} section ${mark.kind} ${mark.origin} ${mark.id}${mark.parent ? ` in ${mark.parent}` : ""}`
          : `${PREFIX} end ${mark.id}`
      assert.equal(line, expected, `${output.name}: the mark is written in another form`)
      assert.match(mark.id, MARK_ID, `${output.name}: the id ${mark.id} has another form`)
    })
  }
})

test("TST-HRN-101: parseMarks remains backwards-compatible with legacy verbose context marks", () => {
  const legacy = [
    `${PREFIX} This is a context landmark that situates the rattorney.request of r1 within your context: cmon-rattorney-aaaaaaaaaaaa. It refers to cmon-rattorney-000000000000. It can serve as a point of reference.`,
    `${PREFIX} This is the start of a context section that holds the rattorney.task of t-1 within your context: cmon-rattorney-bbbbbbbbbbbb. It lies inside cmon-rattorney-cccccccccccc. It can serve as a point of reference.`,
    "body",
    `${PREFIX} This is the end of the context section cmon-rattorney-bbbbbbbbbbbb. It can serve as a point of reference.`,
  ].join("\n")
  const parsed = parseMarks(legacy)
  assert.deepEqual(parsed, [
    {
      kind: "rattorney.request",
      origin: "r1",
      id: "cmon-rattorney-aaaaaaaaaaaa",
      refs: ["cmon-rattorney-000000000000"],
      start: false,
      landmark: true,
    },
    {
      kind: "rattorney.task",
      origin: "t-1",
      id: "cmon-rattorney-bbbbbbbbbbbb",
      parent: "cmon-rattorney-cccccccccccc",
      start: true,
      landmark: false,
    },
    {
      kind: "",
      id: "cmon-rattorney-bbbbbbbbbbbb",
      start: false,
      landmark: false,
    },
  ])
})
}

// --- request-landmarks.test.ts ---
{
/** An engine whose session waits for the reading of its governing message. */
async function unreadEngine(session: string): Promise<RequestContractEngine> {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session, prompt: "Do A.", origin: "user" })
  return engine
}

test("a reading that continues a request that is not on record is refused, and the refusal names the id", async () => {
  const engine = await unreadEngine("ses_c")

  const refused = await engine.recordReading({
    session: "ses_c",
    requests: [{ "requested-action": "do B", "expected-result": "B done", continues: "no_such_request_r1" }],
  })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /no request no_such_request_r1 in the records this checkout can read/)
  assert.match(refused.message, /leave the continues field out/)

  // The reading is refused whole: none of its requests is on record.
  const records = await engine.viewSession("ses_c")
  assert.equal(records[0].requests.length, 0)
})

test("a reading whose continues id is empty is refused, not continued in silence", async () => {
  const engine = await unreadEngine("ses_e")

  const refused = await engine.recordReading({
    session: "ses_e",
    requests: [{ "requested-action": "do B", "expected-result": "B done", continues: "   " }],
  })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /the continues id is empty/)

  const records = await engine.viewSession("ses_e")
  assert.equal(records[0].requests.length, 0)
})
}

// --- decisions-are-recorded-in-one-place.test.ts ---
{
/**
 * Every decision of rattorney is recorded by `recordDecision` and nowhere else.
 *
 * The context specification asks for a landmark of the kind `rattorney.decision` in the output
 * that records a decision, and squirrelevant can see a decision only by that landmark. A path
 * that writes a decision past the function is the gap this test closes: three of the four paths
 * once wrote one without a landmark.
 *
 * Proves TST-HRN-100 — the system requirement whose proof this suite carries.
 */

const SRC = join(import.meta.dirname, "..", "..", "src")
const RECORDING_FILE = join("core", "request-decisions.ts")
/** An assignment to the decision of a request: `x.decision =`, but not `==` or `===`. */
const DECISION_WRITE = /\.decision\s*=(?!=)/

/** Every source file of the project, by its path below `src`. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith(".ts") ? [path] : []
  })
}

test("TST-HRN-100: a decision is written only by recordDecision", () => {
  const writers: string[] = []
  for (const file of sourceFiles(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n")
    lines.forEach((line, index) => {
      if (DECISION_WRITE.test(line)) writers.push(`${relative(SRC, file)}:${index + 1}`)
    })
  }
  assert.deepEqual(
    writers.map((writer) => writer.split(":")[0]),
    [RECORDING_FILE],
    `a decision is written outside recordDecision: ${writers.join(", ")}`,
  )
})
}
