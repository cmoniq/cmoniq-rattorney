import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after } from "node:test"
import { compileRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import {
  DEFAULT_FEATURES,
  loadRattorneyRizzdeck,
  rattorneyRizzdeckContext,
  type AttorneyConfig,
  type FeaturesConfig,
} from "../src/index.js"

/**
 * The instruction of the rizzdeck that answers a refused close of a landed task with the
 * confirmation of the repaired delivery, and the task skill that names the same way out.
 *
 * Proves TST-RAT-155 and TST-RAT-190 — the deck carries the way out that the command offers.
 */

const deck = loadRattorneyRizzdeck()
const ID = "rattorney-confirm-delivery-after-repair"
const CONFIRM = "rattorney task confirm-delivery"
const CLOSE = "rattorney task close"
/** The refusal of `rattorney task close` while the delivery of the task is not at `close`. */
const CLOSE_REFUSAL = "Complete delivery and confirm the landed revision on main before closing."

const HOME = mkdtempSync(join(tmpdir(), "rattorney-skills-deck-confirm-"))
after(() => rmSync(HOME, { recursive: true, force: true }))

/** The rizzplay of the deck, compiled for the features of the machine. */
function rizzplayOf(features: FeaturesConfig): Rizzplay {
  const context = rattorneyRizzdeckContext({
    config: { store: { backend: "local" } } as AttorneyConfig,
    features,
    tools: {},
    ide: "opencode",
    env: { HOME },
  })
  return compileRizzplay(deck, context)
}

test("a refused close of a landed task brings the confirmation and the close", () => {
  const instruction = rizzplayOf({ ...DEFAULT_FEATURES, tasks: true }).conditionalInstructions.find(entry => entry.id === ID)
  assert.ok(instruction !== undefined, `${ID} is no instruction of the deck`)
  assert.deepEqual(instruction.on, ["tool.after"])
  const pattern = instruction.trigger?.when?.outputMatches
  assert.ok(pattern !== undefined, `${ID} has no output trigger`)
  assert.match(`REFUSED: ${CLOSE_REFUSAL}`, new RegExp(pattern, "i"))
  assert.doesNotMatch("Task t-1 closed as completed.", new RegExp(pattern, "i"))
  for (const form of [instruction.forms.full, instruction.forms.brief, instruction.trigger?.followUpAction ?? ""]) {
    assert.ok(form.includes(CONFIRM) && form.includes(CLOSE), `a form of ${ID} misses a command: ${form}`)
  }
})

test("the task skill names the confirmation, and without the tasks the instruction is gone", () => {
  const skill = rizzplayOf({ ...DEFAULT_FEATURES, tasks: true }).skills.find(entry => entry.id === "manage-tasks")
  assert.ok(skill !== undefined)
  assert.ok(JSON.stringify(skill).includes(CONFIRM), "manage-tasks does not name the confirmation")
  const off = rizzplayOf({ ...DEFAULT_FEATURES, tasks: false })
  assert.ok(!off.conditionalInstructions.some(entry => entry.id === ID), `${ID} is still there without the tasks`)
})
