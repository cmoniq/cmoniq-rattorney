import test from "node:test"
import assert from "node:assert/strict"
import {
  buildJudgePrompt,
  compareQualityReports,
  evaluateReadingDeterministic,
  formatQualityReportText,
  parseJudgeResponse,
  summarizeQualityReport,
  type MessageRecord,
} from "../src/index.js"

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "msg:2026-12-21T21-00-00-000Z:ses_eval",
    schemaVersion: 2,
    type: "message",
    session: "ses_eval",
    received: "2026-12-21T21:00:00.000Z",
    stamp: "2026-12-21T21-00-00-000Z",
    state: "working",
    prompt: "Please improve the hook ordering so turn 1 receives request-reading.",
    index: 1,
    origin: "user",
    ide: "antigravity",
    fields: { model: "claude-opus-4-6" },
    requests: [],
    updatedAt: "2026-12-21T21:00:00.000Z",
    ...overrides,
  }
}

test("evaluateReadingDeterministic flags cross-ear duplication, appeal-in-facts, and desire mood sentiments", () => {
  const duplicated = makeMessage({
    prompt: "Retire the blue active indicator color — this is still not good!!",
    message: {
      facts: "Simon asks to retire the blue active indicator color across the workflow UI.",
      "self-disclosure": "Simon wants to retire the blue active indicator color across the workflow UI.",
      mood: [{ target: "blue active indicator color", sentiment: "wants it retired" }],
    },
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          title: "Retire blue active color",
          "requested-action": "Retire the blue active indicator color across the workflow UI.",
          "expected-result": "Retire the blue active indicator color across the workflow UI.",
          "higher-goal": "Retire the blue active indicator color across the workflow UI.",
        },
      },
    ],
  })

  const scored = evaluateReadingDeterministic(duplicated)
  assert.equal(scored.issues.factsAppealLead, true)
  assert.ok(scored.issues.factsVsActionContainment >= 0.8)
  assert.ok(scored.issues.selfDisclosureVsFactsContainment >= 0.8)
  assert.ok(scored.issues.actionVsExpectedJaccard >= 0.8)
  assert.ok(scored.issues.higherGoalMaxJaccard >= 0.8)
  assert.deepEqual(scored.issues.invalidMoodSentiments, ["wants it retired"])
  assert.equal(scored.uniquenessScore, 0)
  assert.ok(scored.issues.flags.includes("appeal-in-facts"))
})

test("evaluateReadingDeterministic rewards genuinely distinct four-ears readings with 100/100 uniqueness", () => {
  const clean = makeMessage({
    prompt: "Still broken!! Fix the hook ordering cleanly — I will not tolerate flaky workarounds.",
    message: {
      facts: "Rizzstructions currently dispatches before rattorney writes contract state on prompt hooks.",
      "self-disclosure": "Simon insists on eliminating systemic root causes rather than tolerating recurring friction.",
      mood: [{ target: "recurring hook ordering failures", sentiment: "frustrated and emphatic" }],
    },
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          title: "Sort ide-adapter tools by dispatch order",
          "requested-action": "Add Tool.order sorting in ide-adapter and set rizzstructions order to 10.",
          "expected-result": "Unit tests and live Turn 1 prompt hooks deliver request-reading after rattorney records the message.",
          "higher-goal": "Ensure reliable first-turn four-ears guidance across every agentic IDE.",
        },
      },
    ],
  })

  const scored = evaluateReadingDeterministic(clean)
  assert.equal(scored.uniquenessScore, 100)
  assert.deepEqual(scored.issues.flags, [])
  assert.equal(scored.issues.missedToneCue, false)
  assert.equal(scored.issues.missedDisclosureCue, false)
})

test("evaluateReadingDeterministic detects program-origin leaks and missed cues", () => {
  const leaked = makeMessage({
    session: "ses_taskybara-t-966553-1797886187035",
    ide: "opencode",
    origin: "unknown",
    prompt: "Autonomous batch task t-966553: log the room plan.",
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          "requested-action": "Log room plan fields.",
          "expected-result": "Log line prints task_id and model.",
        },
      },
    ],
  })
  const leakScored = evaluateReadingDeterministic(leaked)
  assert.equal(leakScored.issues.programLeak, true)
  assert.equal(leakScored.issues.missedToneCue, false)

  const missed = makeMessage({
    prompt: "The workflow animation is fabulous!! I care about butter-smooth motion.",
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          "requested-action": "Refine the parcel entrance easing curve.",
          "expected-result": "Parcel transitions smoothly with zero flicker.",
        },
      },
    ],
  })
  const missedScored = evaluateReadingDeterministic(missed)
  assert.equal(missedScored.issues.missedToneCue, true)
  assert.equal(missedScored.issues.missedDisclosureCue, true)
})

test("buildJudgePrompt and parseJudgeResponse handle raw JSON, fenced JSON, and reject malformed outputs", () => {
  const prompt = buildJudgePrompt(makeMessage())
  assert.match(prompt, /earSeparation/)
  assert.match(prompt, /factsPurity/)
  assert.match(prompt, /duplicationVerdict/)

  const okFenced = parseJudgeResponse(
    '```json\n{"earSeparation":5,"factsPurity":4,"speakerAndMood":5,"appealClarity":5,"goalAndAmbiguity":4,"duplicationVerdict":"distinct","rationale":"Every ear captures distinct signal."}\n```',
  )
  assert.equal(okFenced.ok, true)
  if (okFenced.ok) {
    assert.equal(okFenced.score.average, 4.6)
    assert.equal(okFenced.score.duplicationVerdict, "distinct")
  }

  const badRange = parseJudgeResponse(
    '{"earSeparation":6,"factsPurity":4,"speakerAndMood":5,"appealClarity":5,"goalAndAmbiguity":4,"duplicationVerdict":"distinct","rationale":"Out of range."}',
  )
  assert.equal(badRange.ok, false)

  const badText = parseJudgeResponse("Not JSON at all")
  assert.equal(badText.ok, false)
})

test("summarizeQualityReport, compareQualityReports, and formatQualityReportText produce structured deltas", () => {
  const weak = evaluateReadingDeterministic(
    makeMessage({
      ide: "claude-code",
      message: { facts: "Simon asks to fix the timeout." },
      requests: [{ id: "r1", state: "open", reading: { "requested-action": "Fix the timeout.", "expected-result": "Timeout is 30s." } }],
    }),
  )
  const strong = evaluateReadingDeterministic(
    makeMessage({
      ide: "antigravity",
      message: {
        facts: "HTTP requests time out after 5s in staging.",
        "self-disclosure": "Simon prioritizes predictable latency over aggressive retries.",
      },
      requests: [
        {
          id: "r2",
          state: "open",
          reading: {
            "requested-action": "Raise the HTTP client timeout to 30s.",
            "expected-result": "Staging integration test completes with zero 504 errors.",
          },
        },
      ],
    }),
  )

  const baseline = summarizeQualityReport([weak], "2026-12-21T10:00:00Z")
  const current = summarizeQualityReport([strong], "2026-12-22T10:00:00Z")
  const delta = compareQualityReports(baseline, current)

  assert.ok(delta.deltaAvgUniqueness > 0)
  assert.equal(delta.deltaFactsAppealLeadRate, -100)
  const text = formatQualityReportText(current, delta)
  assert.match(text, /Four-Ears Quality Report/)
  assert.match(text, /Delta vs baseline/)
  assert.match(text, /antigravity/)
})
