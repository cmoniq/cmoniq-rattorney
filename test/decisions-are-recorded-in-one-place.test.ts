import test from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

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
