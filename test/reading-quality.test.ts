import test from "node:test"
import assert from "node:assert/strict"
import {
  buildJudgePrompt,
  compareQualityReports,
  evaluateReadingDeterministic,
  formatQualityReportText,
  type MessageRecord,
  parseJudgeResponse,
  summarizeQualityReport,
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
      facts: "The user asks to retire the blue active indicator color across the workflow UI.",
      "self-disclosure": "The user wants to retire the blue active indicator color across the workflow UI.",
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
      "self-disclosure": "The developer insists on eliminating systemic root causes rather than tolerating recurring friction.",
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

test("evaluateReadingDeterministic catches choice-expanded facts, mid-sentence appeal echoes, desire-led self-disclosure, and cross-session program leaks without word-boundary false positives", () => {
  // Choice-expanded facts (0.35..0.54 containment band) + mid-sentence appeal echo + desire-led self-disclosure.
  const choiceExpanded = makeMessage({
    prompt: "1A",
    message: {
      facts:
        "The user chose Option 1A (sync lockfile, run site checks, verify live routes, and deploy after release wave) and asked whether the stale branch can be pruned.",
      "self-disclosure": "Wants to move straight into Slice 2 packaging and release preparation.",
    },
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          "requested-action":
            "Sync install-prompts.lock.json, run site checks, deploy cmoniq.eu, and inspect stale branch status.",
          "expected-result": "Site checks exit 0, live HTTP 200 verified, and branch status reported.",
        },
      },
    ],
  })
  const choiceScored = evaluateReadingDeterministic(choiceExpanded)
  assert.equal(choiceScored.issues.factsAppealLead, true)
  assert.equal(choiceScored.issues.factsChoiceExpanded, true)
  assert.equal(choiceScored.issues.selfDisclosureDesire, true)
  assert.ok(choiceScored.issues.flags.includes("appeal-in-facts"))
  assert.ok(choiceScored.issues.flags.some((f) => f.startsWith("choice-expanded-facts(")))
  assert.ok(choiceScored.issues.flags.includes("sd-desire-lead"))

  // Concise decision anchor without checklist expansion stays clean.
  const conciseChoice = makeMessage({
    prompt: "1A",
    message: {
      facts: "Option 1A was selected from the icon audit.",
    },
    requests: [
      {
        id: "r1",
        state: "open",
        reading: {
          "requested-action": "Align org-kit table icons with boxed cardstock tiles and run kit checks.",
          "expected-result": "readmeerkat org-kit check exits 0 with zero findings.",
        },
      },
    ],
  })
  const conciseScored = evaluateReadingDeterministic(conciseChoice)
  assert.equal(conciseScored.issues.factsAppealLead, false)
  assert.equal(conciseScored.issues.factsChoiceExpanded, false)
  assert.equal(conciseScored.uniquenessScore, 100)

  // Untagged cross-session automated notices count as program-origin leaks and never trigger human cue misses.
  for (const prompt of [
    '<cross-session-message from="uds:/tmp/sock" from-name="review">Handover: I prefer clean diffs.</cross-session-message>',
    '[Cross-session idle notice] "Peer session" finished its turn — great!!',
  ]) {
    const leak = evaluateReadingDeterministic(
      makeMessage({
        origin: "user",
        ide: "claude-code",
        prompt,
        requests: [{ id: "r1", state: "open", reading: { "requested-action": "Check peer status.", "expected-result": "Status checked." } }],
      }),
    )
    assert.equal(leak.issues.programLeak, true)
    assert.equal(leak.issues.missedToneCue, false)
    assert.equal(leak.issues.missedDisclosureCue, false)
  }

  // Substring words ("through", "enough", "whatever", "reply to me", "broken link") and pasted code blocks do not false-positive.
  const noFalsePositive = evaluateReadingDeterministic(
    makeMessage({
      prompt:
        'Work through the remaining tasks cleanly; enough retries, whatever comes back reply to me about the broken link.\n```\nfrustrating ugh!! I care about logs\n```\n<pasted_content id="1">hate this!!</pasted_content>',
      requests: [
        {
          id: "r1",
          state: "open",
          reading: {
            "requested-action": "Audit the remaining tasks and inspect the link status.",
            "expected-result": "Status table lists every remaining task and link HTTP code.",
          },
        },
      ],
    }),
  )
  assert.equal(noFalsePositive.issues.missedToneCue, false)
  assert.equal(noFalsePositive.issues.missedDisclosureCue, false)
  assert.equal(noFalsePositive.uniquenessScore, 100)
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
      message: { facts: "The user asks to fix the timeout." },
      requests: [{ id: "r1", state: "open", reading: { "requested-action": "Fix the timeout.", "expected-result": "Timeout is 30s." } }],
    }),
  )
  const strong = evaluateReadingDeterministic(
    makeMessage({
      ide: "antigravity",
      message: {
        facts: "HTTP requests time out after 5s in staging.",
        "self-disclosure": "The developer prioritizes predictable latency over aggressive retries.",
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
