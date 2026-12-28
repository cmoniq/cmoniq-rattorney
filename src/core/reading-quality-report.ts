import {
  QUALITY_THRESHOLDS,
  type ReadingQualityEntry,
} from "./reading-quality.js"

/**
 * Aggregation, before/after comparison, and human-readable formatting for four-ears quality reports.
 */

export interface QualityJudgeAverages {
  readonly judgedCount: number
  readonly earSeparation: number
  readonly factsPurity: number
  readonly speakerAndMood: number
  readonly appealClarity: number
  readonly goalAndAmbiguity: number
  readonly overall: number
  readonly heavyDuplicationRate: number
}

export interface QualityBucketSummary {
  readonly messages: number
  readonly requests: number
  readonly avgUniqueness: number
  readonly fillRates: {
    readonly facts: number
    readonly selfDisclosure: number
    readonly mood: number
    readonly higherGoal: number
    readonly ambiguity: number
  }
  readonly defectRates: {
    readonly factsAppealLead: number
    readonly factsChoiceExpanded: number
    readonly highFactsActionOverlap: number
    readonly highSelfDisclosureOverlap: number
    readonly selfDisclosureDesire: number
    readonly highActionExpectedOverlap: number
    readonly invalidMood: number
    readonly missedToneCue: number
    readonly programLeak: number
  }
  readonly judge?: QualityJudgeAverages
}

export interface QualityReport {
  readonly generatedAt: string
  readonly totalMessages: number
  readonly totalRequests: number
  readonly overall: QualityBucketSummary
  readonly byIde: Readonly<Record<string, QualityBucketSummary>>
  readonly byModel: Readonly<Record<string, QualityBucketSummary>>
  readonly worstOffenders: readonly ReadingQualityEntry[]
  readonly cleanExemplars: readonly ReadingQualityEntry[]
  readonly entries: readonly ReadingQualityEntry[]
}

export interface QualityComparison {
  readonly baselineAt: string
  readonly currentAt: string
  readonly deltaAvgUniqueness: number
  readonly deltaFactsAppealLeadRate: number
  readonly deltaHighFactsActionOverlapRate: number
  readonly deltaInvalidMoodRate: number
  readonly deltaJudgeOverall?: number
  readonly deltaJudgeEarSeparation?: number
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function pct(part: number, total: number): number {
  return total === 0 ? 0 : round1((part / total) * 100)
}

function summarizeBucket(entries: readonly ReadingQualityEntry[]): QualityBucketSummary {
  const messages = entries.length
  const requests = entries.reduce((sum, entry) => sum + entry.requestCount, 0)
  const avgUniqueness =
    messages === 0 ? 0 : round1(entries.reduce((sum, entry) => sum + entry.uniquenessScore, 0) / messages)

  const factsFilled = entries.filter((e) => e.filled.facts).length
  const sdFilled = entries.filter((e) => e.filled.selfDisclosure).length
  const moodFilled = entries.filter((e) => e.filled.mood).length
  const hgFilled = entries.reduce((sum, e) => sum + e.filled.higherGoalCount, 0)
  const ambFilled = entries.reduce((sum, e) => sum + e.filled.ambiguityCount, 0)

  const factsAppealLead = entries.filter((e) => e.issues.factsAppealLead).length
  const factsChoiceExpanded = entries.filter((e) => e.issues.factsChoiceExpanded).length
  const highFactsActionOverlap = entries.filter(
    (e) =>
      e.issues.factsVsActionContainment >= QUALITY_THRESHOLDS.factsActionContainment ||
      e.issues.factsVsActionJaccard >= QUALITY_THRESHOLDS.factsActionJaccard,
  ).length
  const highSelfDisclosureOverlap = entries.filter(
    (e) =>
      e.issues.selfDisclosureVsFactsContainment >= QUALITY_THRESHOLDS.selfDisclosureContainment ||
      e.issues.selfDisclosureVsActionContainment >= QUALITY_THRESHOLDS.selfDisclosureContainment,
  ).length
  const selfDisclosureDesire = entries.filter((e) => e.issues.selfDisclosureDesire).length
  const highActionExpectedOverlap = entries.filter(
    (e) => e.issues.actionVsExpectedJaccard >= QUALITY_THRESHOLDS.actionExpectedJaccard,
  ).length
  const invalidMood = entries.filter((e) => e.issues.invalidMoodSentiments.length > 0).length
  const missedToneCue = entries.filter((e) => e.issues.missedToneCue).length
  const programLeak = entries.filter((e) => e.issues.programLeak).length

  const judged = entries.filter((e) => e.judge !== undefined)
  const judge: QualityJudgeAverages | undefined =
    judged.length === 0
      ? undefined
      : {
          judgedCount: judged.length,
          earSeparation: round2(judged.reduce((s, e) => s + e.judge!.earSeparation, 0) / judged.length),
          factsPurity: round2(judged.reduce((s, e) => s + e.judge!.factsPurity, 0) / judged.length),
          speakerAndMood: round2(judged.reduce((s, e) => s + e.judge!.speakerAndMood, 0) / judged.length),
          appealClarity: round2(judged.reduce((s, e) => s + e.judge!.appealClarity, 0) / judged.length),
          goalAndAmbiguity: round2(judged.reduce((s, e) => s + e.judge!.goalAndAmbiguity, 0) / judged.length),
          overall: round2(judged.reduce((s, e) => s + e.judge!.average, 0) / judged.length),
          heavyDuplicationRate: pct(
            judged.filter((e) => e.judge!.duplicationVerdict === "heavy-duplication").length,
            judged.length,
          ),
        }

  return {
    messages,
    requests,
    avgUniqueness,
    fillRates: {
      facts: pct(factsFilled, messages),
      selfDisclosure: pct(sdFilled, messages),
      mood: pct(moodFilled, messages),
      higherGoal: pct(hgFilled, requests),
      ambiguity: pct(ambFilled, requests),
    },
    defectRates: {
      factsAppealLead: pct(factsAppealLead, messages),
      factsChoiceExpanded: pct(factsChoiceExpanded, messages),
      highFactsActionOverlap: pct(highFactsActionOverlap, messages),
      highSelfDisclosureOverlap: pct(highSelfDisclosureOverlap, messages),
      selfDisclosureDesire: pct(selfDisclosureDesire, messages),
      highActionExpectedOverlap: pct(highActionExpectedOverlap, messages),
      invalidMood: pct(invalidMood, messages),
      missedToneCue: pct(missedToneCue, messages),
      programLeak: pct(programLeak, messages),
    },
    ...(judge ? { judge } : {}),
  }
}

function groupBy(
  entries: readonly ReadingQualityEntry[],
  keyOf: (entry: ReadingQualityEntry) => string,
): Record<string, QualityBucketSummary> {
  const buckets = new Map<string, ReadingQualityEntry[]>()
  for (const entry of entries) {
    const key = keyOf(entry)
    const list = buckets.get(key)
    if (list) list.push(entry)
    else buckets.set(key, [entry])
  }
  const out: Record<string, QualityBucketSummary> = {}
  for (const [key, list] of [...buckets.entries()].sort((a, b) => b[1].length - a[1].length)) {
    out[key] = summarizeBucket(list)
  }
  return out
}

/** Aggregate per-reading evaluations into a full quality report with IDE/model slices. */
export function summarizeQualityReport(
  entries: readonly ReadingQualityEntry[],
  generatedAt: string = new Date().toISOString(),
): QualityReport {
  const overall = summarizeBucket(entries)
  const worstOffenders = [...entries]
    .filter((entry) => entry.issues.flags.length > 0)
    .sort((a, b) => a.uniquenessScore - b.uniquenessScore || b.issues.flags.length - a.issues.flags.length)
    .slice(0, 5)
  const cleanExemplars = [...entries]
    .filter((entry) => entry.issues.flags.length === 0 && (entry.filled.selfDisclosure || entry.filled.mood))
    .sort((a, b) => b.uniquenessScore - a.uniquenessScore)
    .slice(0, 3)

  return {
    generatedAt,
    totalMessages: overall.messages,
    totalRequests: overall.requests,
    overall,
    byIde: groupBy(entries, (entry) => entry.ide),
    byModel: groupBy(entries, (entry) => entry.model),
    worstOffenders,
    cleanExemplars,
    entries,
  }
}

/** Compute deltas between a saved baseline report and a current report. */
export function compareQualityReports(baseline: QualityReport, current: QualityReport): QualityComparison {
  const deltaJudgeOverall =
    baseline.overall.judge && current.overall.judge
      ? round2(current.overall.judge.overall - baseline.overall.judge.overall)
      : undefined
  const deltaJudgeEarSeparation =
    baseline.overall.judge && current.overall.judge
      ? round2(current.overall.judge.earSeparation - baseline.overall.judge.earSeparation)
      : undefined

  return {
    baselineAt: baseline.generatedAt,
    currentAt: current.generatedAt,
    deltaAvgUniqueness: round1(current.overall.avgUniqueness - baseline.overall.avgUniqueness),
    deltaFactsAppealLeadRate: round1(
      current.overall.defectRates.factsAppealLead - baseline.overall.defectRates.factsAppealLead,
    ),
    deltaHighFactsActionOverlapRate: round1(
      current.overall.defectRates.highFactsActionOverlap - baseline.overall.defectRates.highFactsActionOverlap,
    ),
    deltaInvalidMoodRate: round1(current.overall.defectRates.invalidMood - baseline.overall.defectRates.invalidMood),
    ...(deltaJudgeOverall !== undefined ? { deltaJudgeOverall } : {}),
    ...(deltaJudgeEarSeparation !== undefined ? { deltaJudgeEarSeparation } : {}),
  }
}

function signed(n: number, suffix = ""): string {
  return `${n >= 0 ? "+" : ""}${n}${suffix}`
}

/** Format a quality report (and optional comparison) as a concise terminal report. */
export function formatQualityReportText(report: QualityReport, comparison?: QualityComparison): string {
  const lines: string[] = []
  const o = report.overall
  lines.push(`=== Four-Ears Quality Report (${report.totalMessages} messages, ${report.totalRequests} requests) ===`)
  lines.push(`Uniqueness score: ${o.avgUniqueness}/100`)
  lines.push(
    `Anti-duplication defects: appeal-in-facts=${o.defectRates.factsAppealLead}%  choice-facts=${o.defectRates.factsChoiceExpanded}%  facts~action=${o.defectRates.highFactsActionOverlap}%  sd-overlap=${o.defectRates.highSelfDisclosureOverlap}%  sd-desire=${o.defectRates.selfDisclosureDesire}%  action~expected=${o.defectRates.highActionExpectedOverlap}%  invalid-mood=${o.defectRates.invalidMood}%  missed-tone=${o.defectRates.missedToneCue}%  program-leak=${o.defectRates.programLeak}%`,
  )
  lines.push(
    `Fill rates: facts=${o.fillRates.facts}%  self-disclosure=${o.fillRates.selfDisclosure}%  mood=${o.fillRates.mood}%  higher-goal=${o.fillRates.higherGoal}%  ambiguity=${o.fillRates.ambiguity}%`,
  )

  if (o.judge) {
    const j = o.judge
    lines.push(
      `LLM Judge (${j.judgedCount} sampled): overall=${j.overall}/5  earSep=${j.earSeparation}  factsPurity=${j.factsPurity}  speakerMood=${j.speakerAndMood}  appeal=${j.appealClarity}  goalAmb=${j.goalAndAmbiguity}  heavyDup=${j.heavyDuplicationRate}%`,
    )
  }

  if (comparison) {
    lines.push("")
    lines.push(`Delta vs baseline (${comparison.baselineAt}):`)
    lines.push(
      `  uniqueness=${signed(comparison.deltaAvgUniqueness)}  appeal-in-facts=${signed(comparison.deltaFactsAppealLeadRate, "pp")}  facts~action=${signed(comparison.deltaHighFactsActionOverlapRate, "pp")}  invalid-mood=${signed(comparison.deltaInvalidMoodRate, "pp")}`,
    )
    if (comparison.deltaJudgeOverall !== undefined) {
      lines.push(
        `  judge-overall=${signed(comparison.deltaJudgeOverall)}  judge-earSep=${signed(comparison.deltaJudgeEarSeparation ?? 0)}`,
      )
    }
  }

  lines.push("")
  lines.push("By IDE:")
  for (const [ide, b] of Object.entries(report.byIde)) {
    const jSuffix = b.judge ? ` judge=${b.judge.overall}/5(sep=${b.judge.earSeparation})` : ""
    lines.push(
      `  ${ide.padEnd(13)} msgs=${String(b.messages).padStart(3)}  uniq=${String(b.avgUniqueness).padStart(5)}  appealInFacts=${String(b.defectRates.factsAppealLead).padStart(5)}%  facts~act=${String(b.defectRates.highFactsActionOverlap).padStart(5)}%  sd=${String(b.fillRates.selfDisclosure).padStart(5)}%  mood=${String(b.fillRates.mood).padStart(5)}%${jSuffix}`,
    )
  }

  const models = Object.entries(report.byModel).filter(([name]) => name !== "unknown")
  if (models.length > 0) {
    lines.push("")
    lines.push("By Model:")
    for (const [model, b] of models) {
      lines.push(
        `  ${model.padEnd(28)} msgs=${String(b.messages).padStart(3)}  uniq=${String(b.avgUniqueness).padStart(5)}  appealInFacts=${String(b.defectRates.factsAppealLead).padStart(5)}%  facts~act=${String(b.defectRates.highFactsActionOverlap).padStart(5)}%`,
      )
    }
  }

  if (report.worstOffenders.length > 0) {
    lines.push("")
    lines.push("Worst offenders (most cross-ear duplication / hygiene defects):")
    for (const e of report.worstOffenders) {
      const jNote = e.judge ? ` | judge=${e.judge.average}/5 (${e.judge.duplicationVerdict}): ${e.judge.rationale}` : ""
      lines.push(
        `  [${e.received.slice(0, 19)} | ${e.ide} | uniq=${e.uniquenessScore}] ${e.issues.flags.join(", ")}${jNote}`,
      )
      lines.push(`    prompt: "${e.promptPreview}"`)
    }
  }

  return lines.join("\n")
}
