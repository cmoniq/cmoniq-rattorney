import { activeBlockedPathsOfRequest } from "../core/blocked-paths.js"
import type { RequestContractEngine } from "../core/engine.js"
import {
  evidenceState, formatValidationVerdict, hasAwaitingQuestions, isChatOnlyRecord,
  isRequestInProgress, phaseOfRequest, questionsOfRequest,
  type MessageRecord, type MoodEntry, type OpenHoldSummary, type RequestEntry, type RequestHold, type RequirementContextSource,
} from "../core/model.js"
import type { NoReplyDefault, PassiveDecisionTrigger } from "../core/no-reply-default.js"

/** Generic neutral sentiments suppressed from the contract state so only genuine tone cues surface. */
const NEUTRAL_SENTIMENTS: ReadonlySet<string> = new Set(["neutral", "none", "matter-of-fact", "calm", "normal", "n/a"])

/** Generic empty self-disclosure filler values suppressed from the contract state. */
const NEUTRAL_DISCLOSURES: ReadonlySet<string> = new Set(["none", "none.", "neutral", "n/a", "-"])

/**
 * The contract state of a session, in the shape the rizzstructions service reads.
 *
 * The service knows the shape of the namespace `contract` and nothing else: a program
 * publishes its state and the service decides what it means. The shape therefore lives here,
 * next to the builder that fills it, and not in the adapter of a host - the CLI, the MCP
 * server and the OpenCode adapter publish the same state.
 */

/** Ambiguity recorded on a request reading. */
export interface ContractStateAmbiguity {
  /** What is ambiguous or underspecified. */
  readonly text: string
  /** Whether the ambiguity halts work until clarified. */
  readonly verdict: "blocking" | "unimportant"
  /** Optional repo-relative paths/prefixes blocked by this ambiguity (`SRQ-RAT-002`, `SRQ-RAT-052`). */
  readonly blockedPaths?: readonly string[]
}

/** Non-filler message-level four-ears context published alongside the contract state. */
export interface ContractStateMessageContext {
  /** What the message revealed about the user's state, priorities, or constraints. */
  readonly selfDisclosure?: string
  /** Observed non-neutral mood entries from the message reading. */
  readonly mood?: readonly MoodEntry[]
}

/** One request of the message that is open. */
export interface ContractStateRequestItem {
  /** What the request asks for. */
  readonly meaning: string
  /** The short headline of the request, when the reading gave one. */
  readonly title?: string
  /** Where the request stands. */
  readonly outcome: "completed" | "judgement needed" | "needs clarification" | "in progress"
  /** The requests this one continues, in the order of the chain. */
  readonly thread: readonly string[]
  /** The result the request expects. */
  readonly expectedResult?: string
  /** The broader purpose behind this request. */
  readonly higherGoal?: string
  /** Ambiguity recorded on the request reading, if any. */
  readonly ambiguity?: ContractStateAmbiguity
  /** The evidence the validation of the request carries. */
  readonly evidence?: string
  /** The questions that wait for the answer of the user. */
  readonly questions?: readonly string[]
  /** Active repo-relative `blockedPaths` scope while blocking questions/ambiguity remain open (`SRQ-RAT-052`). */
  readonly blockedPaths?: readonly string[]
  /** Operations held back pending an explicit developer answer (`SRQ-RAT-226`). */
  readonly holds?: readonly RequestHold[]
  /** Opt-in passive dead-man switch armed on this request (`SRQ-RAT-217`). */
  readonly noReplyDefault?: NoReplyDefault
}

/** One request that a decision settled in the message that is open. */
export interface ContractStateSettledItem {
  /** What the request asked for. */
  readonly meaning: string
  /** The short headline of the request, when the reading gave one. */
  readonly title?: string
  /** How the request was settled. */
  readonly kind: "accepted" | "superseded"
  /** The validation of the request bound its commit approval (D1/D27). */
  readonly commitUnlocked: boolean
  /** Passive trigger when settled automatically via `no-reply default` (`SRQ-RAT-217`) or unvalidated session end (`SRQ-RAT-228`). */
  readonly autoExpired?: PassiveDecisionTrigger
}

/** One request that is still in flight. */
export interface ContractStateActiveRequest {
  /** What the request asks for. */
  readonly meaning: string
  /** The result the request expects. */
  readonly expectedResult?: string
  /** The broader purpose behind this request. */
  readonly higherGoal?: string
  /** Ambiguity recorded on the request reading, if any. */
  readonly ambiguity?: ContractStateAmbiguity
  /** The phase the request stands in. */
  readonly phase: string
  /** The agent works on this request now, and not on every open one. */
  readonly current?: true
}

/**
 * What the session knows about the requirements of the workspace.
 *
 * The facts travel with the contract state: the instruction that asks the agent to identify
 * the requirements needs them.
 */
export interface ContractRequirementFacts {
  /** The workspace registers its requirements in Reqcoon. */
  readonly registered: boolean
  /** A requirement search ran in the turn that is open. */
  readonly searched: boolean
  /** The Reqcoon projects of the workspace. */
  readonly projects: readonly string[]
  /** The claimed task of the session, with its project when known (SRQ-RAT-187, SRQ-RIZ-075). */
  readonly claimedTask?: { readonly id: string; readonly project?: string }
  /** The requirement context of the claimed task of the session, with its freshness. */
  readonly context?: ContractRequirementContext
}

/**
 * The requirement context of the claimed task, as the service reads it (SRQ-RIZ-075).
 *
 * The service tells the agent which requirements govern the work and whether their wording
 * still is the wording the context was taken from.
 */
export interface ContractRequirementContext {
  /** The ids of the requirements that govern the task, with the text hash each had. */
  readonly governing: readonly { readonly id: string; readonly textHash?: string }[]
  /** The ids of the ontology concepts of the context. */
  readonly concepts: readonly string[]
  /** Whether every governing requirement still carries the text hash of the context. */
  readonly fresh: boolean
  /** The ids of the requirements whose wording changed since the context was taken. */
  readonly changed: readonly string[]
  /** Where the context comes from. */
  readonly source: RequirementContextSource
}

/** The contract state of a session, as the service reads it. */
/**
 * What the session knows about the focus of the work.
 *
 * The focus travels with the contract: the publisher sends the contract state on every change of
 * it, and the state carries the focus of the session.
 */
export interface ContractFocusFacts {
  /** The abilities the work of the session needs, as `<kind>:<id>`. */
  readonly abilities: readonly string[]
}

/** The contract state of a session, as the service reads it. */
export interface ContractStateSnapshot {
  /** The focus of the work of the session. */
  readonly focus?: ContractFocusFacts
  /** The phase the message that is open stands in. */
  readonly phase: string
  /** The message raises no work at all. */
  readonly isChatOnly: boolean
  /** Non-filler message-level four-ears context (self-disclosure and non-neutral mood). */
  readonly message?: ContractStateMessageContext
  /** The requests of the message that is open. */
  readonly requests: readonly ContractStateRequestItem[]
  /** Every request of the session that is still in flight. */
  readonly activeRequests: readonly ContractStateActiveRequest[]
  /** The paths the session has written, relative to the root of the repository. */
  readonly paths: readonly string[]
  /** The requests that a decision settled in the message that is open. */
  readonly settled: readonly ContractStateSettledItem[]
  /** Open request holds relevant to the governing message (`SRQ-RAT-226`, `SRQ-RAT-209`). */
  readonly openHolds?: readonly OpenHoldSummary[]
  /** The facts about the requirements of the workspace (the adapter knows them). */
  readonly requirements?: ContractRequirementFacts
  /** The store serves from its offline cache because the remote server is unreachable. */
  readonly offline?: boolean
  /** ISO-8601 timestamp when the current board outage started, when known. */
  readonly offlineSince?: string
}

/** What the builder needs to fill the state of a session. */
export interface ContractStateInput {
  /** The engine: the chain of a request that continues another one is read through it. */
  readonly engine: RequestContractEngine
  /** Every record of the session. */
  readonly records: readonly MessageRecord[]
  /** The record that is open. */
  readonly current: MessageRecord
  /** The ids of the current requests of the session. */
  readonly currentRequestIds?: readonly string[]
  /** The facts about the requirements of the workspace - the caller knows them or not. */
  readonly requirements?: ContractRequirementFacts
  /** The settled items the caller knows precisely (the adapter binds the commit approval). */
  readonly settled?: readonly ContractStateSettledItem[]
}

/**
 * Fill the contract state of a session.
 *
 * The state is what the service needs to decide which instructions are due: the phase of the
 * message that is open, its requests, the requests that are still in flight, the paths the
 * session wrote and the requests that were settled.
 */
export async function buildContractState(input: ContractStateInput): Promise<ContractStateSnapshot> {
  const requests: ContractStateRequestItem[] = []
  for (const request of input.current.requests) {
    requests.push(await buildRequestItem(request, input))
  }

  const activeRequests: ContractStateActiveRequest[] = []
  for (const record of input.records) {
    for (const request of record.requests) {
      if (!isRequestInProgress(request)) continue
      const higherGoal = request.reading?.["higher-goal"]?.trim()
      const ambiguity = ambiguityOf(request)
      activeRequests.push({
        meaning: meaningOfRequest(request),
        ...(request.reading?.["expected-result"]
          ? { expectedResult: request.reading["expected-result"] }
          : {}),
        ...(higherGoal ? { higherGoal } : {}),
        ...(ambiguity ? { ambiguity } : {}),
        phase: phaseOfRequest(request, record),
        ...(input.currentRequestIds?.includes(request.id) ? { current: true as const } : {}),
      })
    }
  }

  const paths = new Set<string>()
  for (const record of input.records) {
    for (const path of record.paths ?? []) paths.add(path)
  }

  const message = buildMessageContext(input.current)
  const openHolds = await input.engine.collectRelevantOpenHolds(input.current, input.records)

  return {
    phase: evidenceState(input.current),
    isChatOnly: isChatOnlyRecord(input.current),
    ...(message ? { message } : {}),
    requests,
    activeRequests,
    paths: [...paths].sort(),
    settled: mergeSettled(settledItemsOfSession(input.records, input.current), input.settled),
    ...(openHolds.length > 0 ? { openHolds } : {}),
    ...(input.requirements ? { requirements: input.requirements } : {}),
  }
}

/** Extract non-filler message-level self-disclosure and non-neutral mood entries. */
function buildMessageContext(record: MessageRecord): ContractStateMessageContext | undefined {
  const rawDisclosure = record.message?.["self-disclosure"]?.trim()
  const selfDisclosure =
    rawDisclosure && !NEUTRAL_DISCLOSURES.has(rawDisclosure.toLowerCase()) ? rawDisclosure : undefined
  const mood = (record.message?.mood ?? []).filter(
    (entry) => !NEUTRAL_SENTIMENTS.has(entry.sentiment.trim().toLowerCase()),
  )
  if (!selfDisclosure && mood.length === 0) return undefined
  return {
    ...(selfDisclosure ? { selfDisclosure } : {}),
    ...(mood.length > 0 ? { mood } : {}),
  }
}

function ambiguityOf(request: RequestEntry): ContractStateAmbiguity | undefined {
  const amb = request.reading?.ambiguity
  if (!amb?.text?.trim()) return undefined
  return {
    text: amb.text.trim(),
    verdict: amb.verdict,
    ...(amb.blockedPaths && amb.blockedPaths.length > 0 ? { blockedPaths: [...amb.blockedPaths] } : {}),
  }
}

/**
 * The requests the message that is open settled.
 *
 * A decision lands on the request it settles - a request of an earlier message - and it
 * carries the time it was taken at. The decisions of the message that is open are the ones
 * that came after it arrived: the requests the reply has to mention.
 */
export function settledItemsOfSession(
  records: readonly MessageRecord[],
  current: MessageRecord,
): ContractStateSettledItem[] {
  const since = Date.parse(current.received)
  const settled: ContractStateSettledItem[] = []
  for (const record of records) {
    for (const request of record.requests) {
      const decision = request.decision
      if (!decision) continue
      const decidedMs = Date.parse(decision.at)
      const noticedMs = decision.noticedAt ? Date.parse(decision.noticedAt) : Number.NaN
      const effectiveMs = Number.isFinite(noticedMs) ? Math.max(decidedMs, noticedMs) : decidedMs
      if (Number.isFinite(since) && effectiveMs < since) continue
      const meaning = meaningOf(request)
      if (!meaning) continue
      const title = titleOf(request)
      settled.push({
        meaning,
        ...(title ? { title } : {}),
        kind: decision.kind,
        commitUnlocked: false,
        ...(decision.trigger ? { autoExpired: decision.trigger } : {}),
      })
    }
  }
  return settled
}

/**
 * The settled items, refined by what the caller knows.
 *
 * A bound commit approval is a fact of the program that holds the approval and not of the
 * record: the caller that bound it names the item it knows, and that item keeps its flag.
 */
function mergeSettled(
  derived: readonly ContractStateSettledItem[],
  known: readonly ContractStateSettledItem[] | undefined,
): ContractStateSettledItem[] {
  if (!known || known.length === 0) return [...derived]
  return derived.map((item) => {
    const match = known.find((k) => k.meaning === item.meaning && k.kind === item.kind)
    return match ? { ...item, commitUnlocked: match.commitUnlocked } : item
  })
}

/** What a request asks for: its action, else its expected result. */
function meaningOf(request: RequestEntry): string | undefined {
  return (
    request.reading?.["requested-action"]?.trim() ||
    request.reading?.["expected-result"]?.trim() ||
    undefined
  )
}

/** The short headline of a request, when the reading gave one. */
function titleOf(request: RequestEntry): string | undefined {
  return request.reading?.title?.trim() || undefined
}

/** What a request asks for, with a neutral name for a request that names nothing. */
function meaningOfRequest(request: RequestEntry): string {
  return meaningOf(request) ?? "request"
}

/** One request of the message that is open: its meaning, its state and its chain. */
async function buildRequestItem(
  request: RequestEntry,
  input: ContractStateInput,
): Promise<ContractStateRequestItem> {
  let outcome: ContractStateRequestItem["outcome"] = "in progress"
  if (request.validation) {
    outcome = formatValidationVerdict(request.validation.verdict)
  } else if (hasAwaitingQuestions(request)) {
    outcome = "needs clarification"
  }

  const thread: string[] = []
  if (request.continues) {
    try {
      const chain = await input.engine.viewThread(request.id)
      for (const step of chain) {
        const label = meaningOf(step.request)
        if (label) thread.push(label)
      }
    } catch {
      // The chain is a courtesy: a store that cannot answer it does not fail the state.
    }
  }

  const title = titleOf(request)
  const questions = questionsOfRequest(request)
  const blockedPaths = activeBlockedPathsOfRequest(request)
  const higherGoal = request.reading?.["higher-goal"]?.trim()
  const ambiguity = ambiguityOf(request)
  return {
    meaning: meaningOfRequest(request),
    ...(title ? { title } : {}),
    outcome,
    thread,
    ...(request.reading?.["expected-result"]
      ? { expectedResult: request.reading["expected-result"] }
      : {}),
    ...(higherGoal ? { higherGoal } : {}),
    ...(ambiguity ? { ambiguity } : {}),
    ...(request.validation?.evidence ? { evidence: request.validation.evidence } : {}),
    ...(questions.length > 0 ? { questions } : {}),
    ...(blockedPaths ? { blockedPaths } : {}),
    ...(request.holds && request.holds.length > 0 ? { holds: request.holds } : {}),
    ...(request.noReplyDefault ? { noReplyDefault: request.noReplyDefault } : {}),
  }
}
