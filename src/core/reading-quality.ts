import {
  MOOD_SENTIMENT_DESIRE_RE,
  MOOD_SENTIMENT_FILLER_RE,
  SELF_DISCLOSURE_DESIRE_RE,
  SELF_DISCLOSURE_FILLER_RE,
} from "./input-patterns.js"
import type { MessageRecord } from "./model.js"

/**
 * Deterministic anti-duplication checks and LLM-as-a-judge rubric for four-ears readings.
 *
 * Measures not only whether four-ears fields are filled, but whether each ear carries distinct,
 * non-redundant signal rather than copying the user's appeal across facts, self-disclosure,
 * mood, and requests.
 */

const STOP_WORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "not", "all", "each", "its",
  "are", "was", "were", "have", "has", "had", "will", "would", "could", "should", "can",
  "only", "also", "just", "when", "where", "what", "which", "about", "there", "their", "then",
  "than", "them", "they", "you", "your", "our", "simon", "user", "developer", "asks", "asked",
  "wants", "wanted", "requests", "requested", "gives", "gave", "please",
])

/** Leading or mid-sentence appeal summary in `facts` (a strong sign the appeal ear leaked into `facts`). */
const APPEAL_VERB_PART =
  "(?:asks?|asked|is\\s+asking|wants?|wanted|requests?|requested|is\\s+requesting|gives?|gave|specifies?|specified|proposes?|is\\s+proposing|needs?|would\\s+like|instructed|directed)"
const SPEAKER_SUBJECT_PART = "(?:simon|the\\s+user|user|the\\s+developer|developer)"
const APPEAL_IN_FACTS_RE = new RegExp(
  `(?:^|[.;:!?]\\s+|\\band\\s+)${SPEAKER_SUBJECT_PART}\\s+${APPEAL_VERB_PART}\\b|(?:^|[.;:!?]\\s+)${SPEAKER_SUBJECT_PART}\\b[^.!?]*\\band\\s+${APPEAL_VERB_PART}\\b`,
  "i",
)

/** Option-choice framing in `facts` (safe when brief, defect when expanding the option checklist from `requested-action`). */
const CHOICE_IN_FACTS_RE =
  /(?:^|[.;:!?]\s+|\band\s+)(?:simon|the user|user|the developer|developer)\s+(?:chose|selected|picked|opted\s+for|confirmed|approved)\b|^option\s+[a-z0-9-]+\s+(?:is|was)\s+(?:chosen|selected|approved)\b/i

/** Prompt markers indicating clear non-neutral emotional tone or strong evaluative stance. */
const TONE_CUE_RE =
  /!{2,}|\?{2,}|\b(?:fabolous|fabulous|phenomenal|awesome|love|hate|annoy\w*|frustrat\w*|still not good|drastically|sake of it|not just any way|disappoint\w*|terrible|horrible|ugh|wtf)\b/i

/** Prompt markers indicating explicit speaker values, principles, or personal boundaries. */
const DISCLOSURE_CUE_RE =
  /\b(?:i will not|i don'?t want|i do not want|i care about|i prefer|i hate|i love|for the sake of it|not just any way|basically i think|basically i thinc|(?:important|matters|essential|critical) to me|my principle|i want .* cleanly)\b/i

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g
const PASTED_CONTENT_BLOCK_RE = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content>/gi

const TASKYBARA_SESSION_PREFIX = "ses_taskybara-"
const CLAUDE_TASK_NOTIFICATION_OPEN = "<task-notification>"
const CROSS_SESSION_MESSAGE_OPEN = "<cross-session-message"
const CROSS_SESSION_IDLE_NOTICE_OPEN = "[Cross-session idle notice]"

/** Overlap thresholds calibrated against real Rattorney readings. */
export const QUALITY_THRESHOLDS = {
  factsActionContainment: 0.55,
  factsActionJaccard: 0.4,
  factsChoiceContainment: 0.35,
  selfDisclosureContainment: 0.55,
  actionExpectedJaccard: 0.55,
  higherGoalJaccard: 0.45,
  maxSentencesPerField: 3,
} as const

export interface DeterministicIssues {
  readonly factsAppealLead: boolean
  readonly factsChoiceExpanded: boolean
  readonly factsVsActionContainment: number
  readonly factsVsActionJaccard: number
  readonly selfDisclosureVsFactsContainment: number
  readonly selfDisclosureVsActionContainment: number
  readonly actionVsExpectedJaccard: number
  readonly higherGoalMaxJaccard: number
  readonly invalidMoodSentiments: readonly string[]
  readonly selfDisclosureFiller: boolean
  readonly selfDisclosureDesire: boolean
  readonly missedToneCue: boolean
  readonly missedDisclosureCue: boolean
  readonly overThreeSentences: readonly string[]
  readonly programLeak: boolean
  readonly flags: readonly string[]
}

export type DuplicationVerdict = "distinct" | "partial-overlap" | "heavy-duplication"

export interface JudgeScore {
  readonly earSeparation: number
  readonly factsPurity: number
  readonly speakerAndMood: number
  readonly appealClarity: number
  readonly goalAndAmbiguity: number
  readonly average: number
  readonly duplicationVerdict: DuplicationVerdict
  readonly rationale: string
}

export interface ReadingQualityEntry {
  readonly id: string
  readonly session: string
  readonly received: string
  readonly ide: string
  readonly model: string
  readonly origin: string
  readonly promptPreview: string
  readonly requestCount: number
  readonly filled: {
    readonly facts: boolean
    readonly selfDisclosure: boolean
    readonly mood: boolean
    readonly higherGoalCount: number
    readonly ambiguityCount: number
  }
  readonly issues: DeterministicIssues
  readonly uniquenessScore: number
  readonly judge?: JudgeScore
}

function contentTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 2 && !STOP_WORDS.has(word)),
  )
}

function tokenJaccard(a: string, b: string): number {
  const setA = contentTokens(a)
  const setB = contentTokens(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let inter = 0
  for (const token of setA) if (setB.has(token)) inter += 1
  return inter / (setA.size + setB.size - inter)
}

function tokenContainment(a: string, b: string): number {
  const setA = contentTokens(a)
  const setB = contentTokens(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let inter = 0
  for (const token of setA) if (setB.has(token)) inter += 1
  return inter / Math.min(setA.size, setB.size)
}

function sentenceCount(text: string): number {
  const cleaned = text.trim()
  if (!cleaned) return 0
  return cleaned.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).filter((part) => part.trim().length > 0).length
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Strip fenced code blocks and pasted-content blocks before scanning for user tone/disclosure cues. */
function stripQuotedPromptRegions(prompt: string): string {
  return prompt.replace(FENCED_CODE_BLOCK_RE, " ").replace(PASTED_CONTENT_BLOCK_RE, " ")
}

/** Detect automated prompts (Taskybara, task notifications, cross-session notices) missing `origin: "program"`. */
function isProgramLeak(record: MessageRecord): boolean {
  if (record.origin === "program") return false
  if (record.session.startsWith(TASKYBARA_SESSION_PREFIX)) return true
  const trimmed = record.prompt.trimStart()
  if (
    trimmed.startsWith(CLAUDE_TASK_NOTIFICATION_OPEN) &&
    (trimmed.includes("<task-id>") || trimmed.includes("</task-notification>"))
  ) {
    return true
  }
  if (trimmed.startsWith(CROSS_SESSION_MESSAGE_OPEN) && trimmed.includes("from=")) return true
  return trimmed.startsWith(CROSS_SESSION_IDLE_NOTICE_OPEN)
}

/** Run deterministic anti-duplication, hygiene, and cue-recall checks on one recorded reading. */
export function evaluateReadingDeterministic(record: MessageRecord): ReadingQualityEntry {
  const facts = record.message?.facts?.trim() ?? ""
  const sd = record.message?.["self-disclosure"]?.trim() ?? ""
  const moods = record.message?.mood ?? []
  const reqs = record.requests ?? []
  const actions = reqs.map((r) => r.reading?.["requested-action"]?.trim() ?? "").filter(Boolean)
  const allActions = actions.join(" ")

  const factsAppealLead = facts.length > 0 && APPEAL_IN_FACTS_RE.test(facts)
  const factsVsActionContainment = round2(facts && allActions ? tokenContainment(facts, allActions) : 0)
  const factsVsActionJaccard = round2(facts && allActions ? tokenJaccard(facts, allActions) : 0)
  const factsChoiceExpanded =
    facts.length > 0 &&
    CHOICE_IN_FACTS_RE.test(facts) &&
    factsVsActionContainment >= QUALITY_THRESHOLDS.factsChoiceContainment
  const selfDisclosureVsFactsContainment = round2(sd && facts ? tokenContainment(sd, facts) : 0)
  const selfDisclosureVsActionContainment = round2(sd && allActions ? tokenContainment(sd, allActions) : 0)

  let actionVsExpectedJaccard = 0
  let higherGoalMaxJaccard = 0
  let higherGoalCount = 0
  let ambiguityCount = 0
  const overThreeSentences: string[] = []

  if (sentenceCount(facts) > QUALITY_THRESHOLDS.maxSentencesPerField) overThreeSentences.push("facts")
  if (sentenceCount(sd) > QUALITY_THRESHOLDS.maxSentencesPerField) overThreeSentences.push("self-disclosure")

  for (const [idx, req] of reqs.entries()) {
    const act = req.reading?.["requested-action"]?.trim() ?? ""
    const exp = req.reading?.["expected-result"]?.trim() ?? ""
    const hg = req.reading?.["higher-goal"]?.trim() ?? ""
    if (hg) higherGoalCount += 1
    if (req.reading?.ambiguity) ambiguityCount += 1
    if (act && exp) actionVsExpectedJaccard = Math.max(actionVsExpectedJaccard, tokenJaccard(act, exp))
    if (hg && act) higherGoalMaxJaccard = Math.max(higherGoalMaxJaccard, tokenJaccard(hg, act))
    if (hg && exp) higherGoalMaxJaccard = Math.max(higherGoalMaxJaccard, tokenJaccard(hg, exp))
    if (sentenceCount(act) > QUALITY_THRESHOLDS.maxSentencesPerField) overThreeSentences.push(`requests[${idx}].requested-action`)
    if (sentenceCount(exp) > QUALITY_THRESHOLDS.maxSentencesPerField) overThreeSentences.push(`requests[${idx}].expected-result`)
    if (sentenceCount(hg) > QUALITY_THRESHOLDS.maxSentencesPerField) overThreeSentences.push(`requests[${idx}].higher-goal`)
  }
  actionVsExpectedJaccard = round2(actionVsExpectedJaccard)
  higherGoalMaxJaccard = round2(higherGoalMaxJaccard)

  const invalidMoodSentiments: string[] = []
  for (const item of moods) {
    const sentiment = item.sentiment?.trim() ?? ""
    if (!sentiment || MOOD_SENTIMENT_FILLER_RE.test(sentiment) || MOOD_SENTIMENT_DESIRE_RE.test(sentiment)) {
      invalidMoodSentiments.push(sentiment || "(empty)")
    }
  }
  const selfDisclosureFiller = sd.length > 0 && SELF_DISCLOSURE_FILLER_RE.test(sd)
  const selfDisclosureDesire = sd.length > 0 && !selfDisclosureFiller && SELF_DISCLOSURE_DESIRE_RE.test(sd)
  const programLeak = isProgramLeak(record)
  const isHumanCandidate = record.origin !== "program" && !programLeak
  const cuePrompt = isHumanCandidate ? stripQuotedPromptRegions(record.prompt) : ""
  const missedToneCue = isHumanCandidate && moods.length === 0 && TONE_CUE_RE.test(cuePrompt)
  const missedDisclosureCue = isHumanCandidate && sd.length === 0 && DISCLOSURE_CUE_RE.test(cuePrompt)

  const flags: string[] = []
  let penalty = 0
  if (factsAppealLead) {
    flags.push("appeal-in-facts")
    penalty += 25
  }
  const highFactsActionOverlap =
    factsVsActionContainment >= QUALITY_THRESHOLDS.factsActionContainment ||
    factsVsActionJaccard >= QUALITY_THRESHOLDS.factsActionJaccard
  if (highFactsActionOverlap) {
    flags.push(`facts-duplicates-action(${factsVsActionContainment})`)
    penalty += 30
  }
  if (factsChoiceExpanded) {
    flags.push(`choice-expanded-facts(${factsVsActionContainment})`)
    if (!highFactsActionOverlap) penalty += 20
  }
  if (selfDisclosureVsFactsContainment >= QUALITY_THRESHOLDS.selfDisclosureContainment) {
    flags.push(`sd-duplicates-facts(${selfDisclosureVsFactsContainment})`)
    penalty += 20
  }
  if (selfDisclosureVsActionContainment >= QUALITY_THRESHOLDS.selfDisclosureContainment) {
    flags.push(`sd-duplicates-action(${selfDisclosureVsActionContainment})`)
    penalty += 20
  }
  if (actionVsExpectedJaccard >= QUALITY_THRESHOLDS.actionExpectedJaccard) {
    flags.push(`action-duplicates-expected(${actionVsExpectedJaccard})`)
    penalty += 20
  }
  if (higherGoalMaxJaccard >= QUALITY_THRESHOLDS.higherGoalJaccard) {
    flags.push(`higher-goal-parrots(${higherGoalMaxJaccard})`)
    penalty += 15
  }
  if (invalidMoodSentiments.length > 0) {
    flags.push(`invalid-mood(${invalidMoodSentiments.join("; ")})`)
    penalty += 20
  }
  if (selfDisclosureFiller) {
    flags.push("sd-filler")
    penalty += 15
  }
  if (selfDisclosureDesire) {
    flags.push("sd-desire-lead")
    penalty += 15
  }
  if (overThreeSentences.length > 0) {
    flags.push(`over-3-sentences(${overThreeSentences.join(",")})`)
    penalty += 10
  }
  if (missedToneCue) {
    flags.push("missed-tone-cue")
    penalty += 10
  }
  if (missedDisclosureCue) {
    flags.push("missed-disclosure-cue")
    penalty += 10
  }
  if (programLeak) {
    flags.push("program-origin-leak")
    penalty += 15
  }

  const rawModel = record.fields?.model
  return {
    id: record.id,
    session: record.session,
    received: record.received,
    ide: record.ide ?? "none",
    model: typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : "unknown",
    origin: record.origin ?? "none",
    promptPreview: record.prompt.replace(/\s+/g, " ").trim().slice(0, 140),
    requestCount: reqs.length,
    filled: {
      facts: facts.length > 0,
      selfDisclosure: sd.length > 0,
      mood: moods.length > 0,
      higherGoalCount,
      ambiguityCount,
    },
    issues: {
      factsAppealLead,
      factsChoiceExpanded,
      factsVsActionContainment,
      factsVsActionJaccard,
      selfDisclosureVsFactsContainment,
      selfDisclosureVsActionContainment,
      actionVsExpectedJaccard,
      higherGoalMaxJaccard,
      invalidMoodSentiments,
      selfDisclosureFiller,
      selfDisclosureDesire,
      missedToneCue,
      missedDisclosureCue,
      overThreeSentences,
      programLeak,
      flags,
    },
    uniquenessScore: Math.max(0, 100 - penalty),
  }
}
