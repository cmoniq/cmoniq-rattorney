import type { MessageRecord } from "./model.js"
import type { DuplicationVerdict, JudgeScore } from "./reading-quality.js"

/**
 * LLM-as-a-judge rubric prompt builder and strict JSON response parser for four-ears readings.
 */

const VALID_VERDICTS: ReadonlySet<string> = new Set(["distinct", "partial-overlap", "heavy-duplication"])

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Build the strict JSON-only LLM-as-a-judge rubric prompt for one prompt-vs-reading pair. */
export function buildJudgePrompt(record: MessageRecord): string {
  const reading = {
    facts: record.message?.facts ?? null,
    "self-disclosure": record.message?.["self-disclosure"] ?? null,
    mood: record.message?.mood ?? null,
    chat: record.message?.chat ?? null,
    requests: (record.requests ?? []).map((r) => ({
      title: r.reading?.title ?? null,
      "requested-action": r.reading?.["requested-action"] ?? null,
      "expected-result": r.reading?.["expected-result"] ?? null,
      "higher-goal": r.reading?.["higher-goal"] ?? null,
      ambiguity: r.reading?.ambiguity ?? null,
    })),
  }

  return [
    "You are grading a Schulz-von-Thun four-ears reading recorded by a coding agent for a developer prompt.",
    "Score STRICTLY on signal uniqueness and semantic accuracy — heavily penalize copying or paraphrasing the same information across ears.",
    "",
    "Rubric (integer 1 to 5 for each dimension; 5 = exemplary, 3 = mixed, 1 = broken/duplicated):",
    "1. earSeparation: Does each populated ear hold strictly distinct information rather than copying/paraphrasing another ear?",
    "2. factsPurity: Does `facts` capture ONLY objective state, decisions, or constraints (or stay null on bare commands), NEVER summarizing what the user asked for?",
    "3. speakerAndMood: Are `self-disclosure` (speaker values/mental model, never a task checklist) and `mood` (short attitude label, never 'neutral' or 'wants X') accurate when cues exist and omitted when absent?",
    "4. appealClarity: Are deliverables cleanly split with concrete `requested-action` and distinct, verifiable `expected-result`?",
    "5. goalAndAmbiguity: Does `higher-goal` add broader WHY beyond `expected-result` (or stay null), and are real underspecifications or factual misconceptions flagged in `ambiguity`?",
    "",
    `Prompt origin: ${record.origin ?? "unknown"}`,
    "Verbatim prompt:",
    "```",
    record.prompt.slice(0, 2500),
    "```",
    "",
    "Recorded four-ears reading:",
    "```json",
    JSON.stringify(reading, null, 2),
    "```",
    "",
    "Return ONLY one valid JSON object matching this exact schema (no markdown commentary outside the JSON):",
    '{"earSeparation":1..5,"factsPurity":1..5,"speakerAndMood":1..5,"appealClarity":1..5,"goalAndAmbiguity":1..5,"duplicationVerdict":"distinct"|"partial-overlap"|"heavy-duplication","rationale":"<= 2 concise sentences naming exact ear strengths or overlaps."}',
  ].join("\n")
}

/** Parse and validate one LLM-as-a-judge JSON response, failing loudly on malformed output. */
export function parseJudgeResponse(raw: string): { ok: true; score: JudgeScore } | { ok: false; error: string } {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  const firstBrace = candidate.indexOf("{")
  const lastBrace = candidate.lastIndexOf("}")
  if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
    return { ok: false, error: `judge output contains no JSON object: ${trimmed.slice(0, 120)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
  } catch (err) {
    return { ok: false, error: `judge output is not valid JSON: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "judge output must be a JSON object" }
  }

  const obj = parsed as Record<string, unknown>
  const keys = ["earSeparation", "factsPurity", "speakerAndMood", "appealClarity", "goalAndAmbiguity"] as const
  const nums: Record<string, number> = {}
  for (const key of keys) {
    const val = obj[key]
    if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > 5) {
      return { ok: false, error: `judge field "${key}" must be an integer 1..5 (got ${JSON.stringify(val)})` }
    }
    nums[key] = val
  }

  const verdict = obj.duplicationVerdict
  if (typeof verdict !== "string" || !VALID_VERDICTS.has(verdict)) {
    return {
      ok: false,
      error: `judge field "duplicationVerdict" must be distinct|partial-overlap|heavy-duplication (got ${JSON.stringify(verdict)})`,
    }
  }
  const rationale = typeof obj.rationale === "string" ? obj.rationale.trim() : ""
  if (!rationale) return { ok: false, error: 'judge field "rationale" must be a non-empty string' }

  const average = round2(
    (nums.earSeparation! + nums.factsPurity! + nums.speakerAndMood! + nums.appealClarity! + nums.goalAndAmbiguity!) / 5,
  )
  return {
    ok: true,
    score: {
      earSeparation: nums.earSeparation!,
      factsPurity: nums.factsPurity!,
      speakerAndMood: nums.speakerAndMood!,
      appealClarity: nums.appealClarity!,
      goalAndAmbiguity: nums.goalAndAmbiguity!,
      average,
      duplicationVerdict: verdict as DuplicationVerdict,
      rationale,
    },
  }
}
