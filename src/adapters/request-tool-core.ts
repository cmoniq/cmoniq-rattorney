/**
 * The request tools of the contract - one implementation for every face.
 *
 * The native tools of the OpenCode adapter and the tools of the MCP server are the same
 * tools: the same arguments, the same answers, the same refusals. Two implementations would
 * drift apart, and an agent that learned one face would be wrong in the other. The core holds
 * the implementation; the faces call it and only carry what is theirs - the session of the
 * call, the checkout of the session and the way a failure of the store is answered.
 */
import { existsSync } from "node:fs"
import { readWorktreeFacts } from "../hooks/git.js"
import { createSessionWorktree } from "../worktree/create-session-worktree.js"
import * as plans from "../core/context-plans.js"
import { renderMarkedOutput } from "../core/context-marks.js"
import { coerceJsonArray } from "./json-array.js"
import { acknowledgeMessage, partsOfOptions, renderMessageView } from "../core/message-view.js"
import { describeArgumentShape, describeReadingParts } from "./opencode-format.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { validateAndApproveRequest, type ValidationTreeCache } from "../hooks/validate-and-approve.js"
import type { AnyValidationVerdict, MessageRecord } from "../core/model.js"
import type { RequestContractEngine, DecisionInput, ReadingRequestInput, RecordReadingInput } from "../core/engine.js"
import type { Store } from "../store/types.js"
import type { FeaturesConfig } from "../charter/features.js"
import type { ContractStateSettledItem } from "./contract-state.js"
import type { RequestToolName } from "./request-tool-schema.js"

export {
  REQUEST_TOOL_NAMES,
  REQUEST_TOOL_DESCRIPTIONS,
  SESSION_PROPERTY,
  requestToolSchema,
  type RequestToolName,
} from "./request-tool-schema.js"

/**
 * What a request tool needs from the face it runs in.
 *
 * The face owns the session of the call, the checkout of the session and the way a failure
 * is answered; the core owns the contract.
 */
export interface RequestToolHost {
  /** The engine: the records of the session and the chain of its requests come from it. */
  readonly engine: RequestContractEngine
  /** The store: the request of another session is found in it. */
  readonly store: Store
  /** The session the call works on. */
  readonly session: string
  /** The root of the checkout of the session (optional). */
  readonly repoRoot?: string
  /** The root of the checkout of the session, resolved per call (optional). */
  readonly resolveRepoRoot?: (session: string) => Promise<string | undefined>
  /** Publish the contract state after the call changed something. */
  readonly publish?: (
    session: string,
    latest?: MessageRecord,
    settled?: ContractStateSettledItem[],
  ) => Promise<void>
  /** Open the record of the session when it is missing; the host names the way out when it cannot. */
  readonly recoverRecord?: (session: string) => Promise<{ ok: true } | { ok: false; message: string }>
  /** Conclude a request that belongs to another session, in the checkout that owns it. */
  readonly closeRequest?: (
    requestId: string,
    kind: "accepted" | "superseded",
    reason?: string,
  ) => Promise<{ closed: string[]; missing: string[] }>
  /** Ensure the worktree of the session exists and return the note naming it (optional). */
  readonly ensureSessionWorktree?: (session: string) => string | undefined
  /** The features of the charter. */
  readonly features?: FeaturesConfig
  /** The log of the face. */
  readonly log?: (line: string) => void
  /** The answer of a failed call - the face fails open with it. */
  readonly fail?: (where: string, err: unknown) => string
}

/** The refusal of a call whose store could not be reached. */
const FAIL_OPEN_TEXT = "The store could not be reached - the call did not happen."

/**
 * Run a request tool and answer with its text.
 *
 * The face catches the failure of the store and answers with it: a tool that fails open
 * tells the agent what did not happen, and it never breaks the session.
 */
export async function runRequestTool(
  name: RequestToolName,
  args: Record<string, unknown>,
  host: RequestToolHost,
): Promise<string> {
  try {
    switch (name) {
      case "read_request": {
        const answer = await readRequest(args, host)
        let note: string | undefined
        try {
          note = host.ensureSessionWorktree?.(host.session)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          host.log?.(`rattorney: session worktree note skipped for ${host.session}: ${message}`)
        }
        return note === undefined ? answer : withNote(answer, note)
      }
      case "clarify_request":
        return await clarifyRequest(args, host)
      case "validate_request":
        return await validateRequest(args, host)
      case "list_session_requests":
        return await listSessionRequests(args, host)
      case "get_request_thread":
        return await getRequestThread(args, host)
      case "list_open_requests":
        return await listOpenRequests(args, host)
      case "close_requests":
        return await closeRequests(args, host)
    }
  } catch (err) {
    return host.fail ? host.fail(name, err) : FAIL_OPEN_TEXT
  }
}

/**
 * The record the reading lands in.
 *
 * The record of the message that came in is opened by the face: the OpenCode adapter reads
 * it from the context of the session, the MCP server from the prompt of the call. A face
 * that cannot open it names the way out.
 */
async function ensureRecord(
  session: string,
  host: RequestToolHost,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (await host.engine.currentRecord(session)) return { ok: true }
  if (host.recoverRecord) {
    const recovered = await host.recoverRecord(session)
    if (!recovered.ok) return recovered
    if (await host.engine.currentRecord(session)) return { ok: true }
  }
  return { ok: false, message: `No open request record for session "${session}".` }
}

/** Tool 1: record the reading of the message and the decisions on earlier open requests. */
async function readRequest(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const session = host.session
  const opened = await ensureRecord(session, host)
  if (!opened.ok) return opened.message

  // The transport does not always deliver a list as a list: the coercion keeps a
  // JSON-encoded array from being dropped on the way in. Unrecognized keys and malformed
  // values stay on the payload so the engine refuses them loudly instead of dropping them.
  const mood = coerceJsonArray(args.mood) ?? args.mood
  const coercedRequests = coerceJsonArray<ReadingRequestInput>(args.requests)
  const requests = coercedRequests ?? (args.requests as ReadingRequestInput[] | undefined)
  const coercedDecisions = coerceJsonArray<DecisionInput>(args.decisions)
  const decisions = coercedDecisions ?? (args.decisions as DecisionInput[] | undefined)

  // The shape of the arrival goes into the log: a reading that is lost leaves no other
  // trace, and the keys and the types say where it was lost without ever repeating a value.
  host.log?.(`rattorney: reading input session_id=${session} shape=${describeArgumentShape(args)}`)

  // Simon's rule of 2026-11-27 is enforced by the engine: the requirement gate runs after the
  // link is resolved, so that a reading can pass with the fresh requirement context of the task
  // it belongs to and not only with a search of the turn (SRQ-RAT-188).

  const res = await host.engine.recordReading({
    ...args,
    session,
    mood,
    requests,
    decisions,
  } as RecordReadingInput)
  host.log?.(`rattorney: reading session_id=${session} ok=${res.ok}${res.ok ? "" : ` reason=${res.message}`}`)
  if (res.violations?.length) reportInputRefusals(res.violations)
  if (!res.ok) {
    // A refusal that only repeats the instruction costs a turn: the tool knows what
    // arrived and can name it.
    return res.message.startsWith("Reading rejected:")
      ? `${res.message} What arrived: ${describeReadingParts(args)}; the arguments were ${describeArgumentShape(args)}.`
      : res.message
  }

  // The decisions settle requests: the commit approval binds at the validation of the
  // request (D1/D27), so a request that carries a validated tree has its commit unlocked.
  const settled = await settledItems(decisions ?? [], host)
  if (res.record) await host.publish?.(session, res.record, settled)

  const ids = res.raisedIds?.length ? ` Request ids: ${res.raisedIds.join(", ")}.` : ""
  const text = toolAcknowledgement(res.message + ids, res.record)
  return renderMarkedOutput(plans.readingPlan(res), text)
}

/** Keep the same acknowledgement on both tool interfaces, including every request state. */
function toolAcknowledgement(message: string, record?: MessageRecord): string {
  return record ? `${message}\n${JSON.stringify(acknowledgeMessage(record))}` : message
}

/** What the settled decisions mean - the fact the contract state carries to the service. */
async function settledItems(
  decisions: readonly DecisionInput[],
  host: RequestToolHost,
): Promise<ContractStateSettledItem[]> {
  const items: ContractStateSettledItem[] = []
  for (const decision of decisions) {
    if (!decision.request) continue
    const record = await host.store.findMessageByRequestId(decision.request)
    const request = record?.requests.find((entry) => entry.id === decision.request)
    const meaning =
      request?.reading?.["requested-action"]?.trim() || request?.reading?.["expected-result"]?.trim()
    const validation = request?.validation
    const commitUnlocked = Boolean(validation?.validatedTree && validation?.validatedPaths?.length)
    if (meaning) items.push({ meaning, kind: decision.kind, commitUnlocked })
  }
  return items
}

/** Tool 2: record the questions that wait for the answer of Simon. */
async function clarifyRequest(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const session = host.session
  const questions = coerceJsonArray<string>(args.questions)?.filter(
    (question): question is string => typeof question === "string",
  )
  const res = await host.engine.recordQuestion({
    session,
    requestId: typeof args.request === "string" ? args.request : undefined,
    question: typeof args.question === "string" ? args.question : undefined,
    questions,
  })
  if (res.record) await host.publish?.(session, res.record)
  host.log?.(`rattorney: clarify session_id=${session} ok=${res.ok}`)
  return renderMarkedOutput(plans.questionPlan(res), toolAcknowledgement(res.message, res.record))
}

/** Tool 3: record validation of one request or a batch (`validations[]`) against expected results. */
async function validateRequest(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const session = host.session
  const resolvedRoot = host.resolveRepoRoot ? await host.resolveRepoRoot(session) : host.repoRoot
  if (args.validations !== undefined) {
    if (args.verdict !== undefined || args.request !== undefined) {
      return 'Validation rejected: pass either top-level request/verdict OR "validations" array, not both.'
    }
    const batch = coerceJsonArray<Record<string, unknown>>(args.validations)
    if (!batch || batch.length === 0) {
      return 'Validation rejected: "validations" must be a non-empty array of { request, verdict, expected-result, evidence } entries.'
    }
    const lines: string[] = []
    const validatedIds: string[] = []
    const treeCache: ValidationTreeCache = new Map()
    let lastRecord: MessageRecord | undefined
    for (const item of batch) {
      const requestId = typeof item?.request === "string" && item.request.trim() ? item.request.trim() : undefined
      const verdict = typeof item?.verdict === "string" ? (item.verdict as AnyValidationVerdict) : undefined
      if (!requestId || !verdict) {
        lines.push('Validation rejected: each entry in "validations" requires non-empty "request" and "verdict".')
        continue
      }
      const current = (await host.store.findMessageByRequestId(requestId)) ?? (await host.engine.currentRecord(session))
      const repoRoot = resolvedRoot || current?.repo || undefined
      const res = await validateAndApproveRequest(host.engine, host.store, {
        session,
        requestId,
        verdict,
        expectedResult: typeof item["expected-result"] === "string" ? item["expected-result"] : undefined,
        evidence: typeof item.evidence === "string" ? item.evidence : undefined,
        repoRoot,
        treeCache,
      })
      if (res.record) lastRecord = res.record
      if (res.ok && res.requestId) validatedIds.push(res.requestId)
      lines.push(res.approvalNote ? `${res.message} ${res.approvalNote}` : res.message)
    }
    if (lastRecord) await host.publish?.(session, lastRecord)
    host.log?.(`rattorney: validation-batch session_id=${session} count=${batch.length} ok=${validatedIds.length}`)
    return renderMarkedOutput(plans.batchVerdictPlan(validatedIds), toolAcknowledgement(lines.join("\n"), lastRecord))
  }

  if (typeof args.verdict !== "string" || !args.verdict.trim()) {
    return 'Validation rejected: pass "verdict" ("completed" or "judgement-needed") or a "validations" batch.'
  }
  const requestId = typeof args.request === "string" ? args.request : undefined
  const current = requestId
    ? ((await host.store.findMessageByRequestId(requestId)) ?? (await host.engine.currentRecord(session)))
    : await host.engine.currentRecord(session)
  const repoRoot = resolvedRoot || current?.repo || undefined
  const res = await validateAndApproveRequest(host.engine, host.store, {
    session,
    requestId,
    verdict: args.verdict as AnyValidationVerdict,
    expectedResult: typeof args["expected-result"] === "string" ? args["expected-result"] : undefined,
    evidence: typeof args.evidence === "string" ? args.evidence : undefined,
    repoRoot,
  })
  if (res.record) await host.publish?.(session, res.record)
  host.log?.(`rattorney: validation session_id=${session} ok=${res.ok}`)
  const text = res.approvalNote ? `${res.message} ${res.approvalNote}` : res.message
  return renderMarkedOutput(plans.verdictPlan(res), toolAcknowledgement(text, res.record))
}

/** Tool 4: read the messages of a session - the governing message, and each part an option names (SRQ-RAT-178). */
async function listSessionRequests(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const named = typeof args.session === "string" && args.session.trim() ? args.session.trim() : undefined
  const target = named ?? host.session
  const parts = partsOfOptions((option) => args[option] === true)
  return renderMessageView(target, await host.engine.viewSession(target), parts)
}

/** Tool 5: read a request and the chain of its continuations. */
async function getRequestThread(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const requestId = typeof args.request === "string" ? args.request.trim() : ""
  const chain = await host.engine.viewThread(requestId)
  return JSON.stringify({ request: requestId, chain }, null, 2)
}

/** Tool 6: list the requests that are in progress. */
async function listOpenRequests(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const named = typeof args.session === "string" && args.session.trim() ? args.session.trim() : undefined
  const open = await host.engine.viewOpen(named)
  return JSON.stringify({ open }, null, 2)
}

/** Tool 7: conclude the requests that are named. */
async function closeRequests(args: Record<string, unknown>, host: RequestToolHost): Promise<string> {
  const defaultKind = args.kind === "superseded" ? "superseded" : "accepted"
  const entries: Array<{ request: string; kind: "accepted" | "superseded" }> = []

  const decisions = coerceJsonArray<{ request?: string; kind?: string }>(args.decisions)
  for (const decision of decisions ?? []) {
    const request = typeof decision?.request === "string" ? decision.request.trim() : ""
    if (!request) continue
    entries.push({ request, kind: decision.kind === "superseded" ? "superseded" : "accepted" })
  }

  const ids = coerceJsonArray<string>(args.requestIds ?? args.ids) ?? []
  for (const raw of ids) {
    if (typeof raw !== "string") continue
    const request = raw.trim()
    if (!request) continue
    entries.push({ request, kind: defaultKind })
  }

  if (entries.length === 0) return "No decision was given - the list is empty."

  const reason = typeof args.reason === "string" ? args.reason : undefined
  const closed: string[] = []
  const missing: string[] = []
  for (const entry of entries) {
    const res = host.closeRequest
      ? await host.closeRequest(entry.request, entry.kind, reason)
      : await host.engine.closeRequests({ requestIds: [entry.request], kind: entry.kind, reason })
    closed.push(...res.closed)
    missing.push(...res.missing)
  }
  await host.publish?.(host.session)
  const parts = [`${closed.length} request(s) concluded.`]
  if (missing.length > 0) parts.push(`Unknown request ids: ${missing.join(", ")}.`)
  return renderMarkedOutput(plans.decisionPlan(closed), parts.join(" "))
}

/**
 * Build a per-host callback that creates the worktree of a session on its first reading
 * and returns the note naming it.
 *
 * Kept explicit on the host so tests running against an in-memory store never touch
 * the live repository of the caller.
 */
export function sessionWorktreeNoteFor(
  repoRoot: string,
): (sessionId: string) => string | undefined {
  const notesBySession = new Map<string, { readonly path: string; readonly note: string }>()
  return (sessionId: string): string | undefined => {
    if (sessionId === "") return undefined
    const known = notesBySession.get(sessionId)
    if (known !== undefined && existsSync(known.path)) return known.note
    const facts = readWorktreeFacts(repoRoot)
    if (!facts) return undefined
    const worktree = createSessionWorktree({ repoRoot: facts.repoRoot, sessionId })
    if (!worktree.declared) return undefined
    const note = [
      `The worktree of the session ${sessionId} is ${worktree.path}.`,
      `Its branch is ${worktree.branch}.`,
      "Work there: every file the session changes belongs to that worktree.",
    ].join(" ")
    notesBySession.set(sessionId, { path: worktree.path, note })
    return note
  }
}

/** The answer of a tool call with the note of the worktree added to it. */
function withNote(answer: string, note: string): string {
  return `${answer}\n\n${note}`
}
