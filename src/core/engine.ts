import { RECORD_SCHEMA_VERSION, hasAwaitingQuestions, makeMessageId, makeStamp, type MessageFieldSource, type MessageOrigin, type MessageRecord, type RequestEntry, type RequirementQuery } from "./model.js"
import { REQUEST_OPEN, REQUEST_UNCONFIRMED, STATE_READING } from "./states.js"
import { readCommitConclusion, recordDecision, undecidedJudgements, type CommitConclusion } from "./request-decisions.js"
import { canGovern, governingCandidates, resolveRequestRecord } from "./target-record.js"
import { viewOpenOf, viewSessionOf, viewThreadOf, type OpenRequestView } from "./view_engine.js"
import { decideWriteGate, type GateResult } from "./write-gate.js"
import { WorkLinker, type WorkLinkPort, type WorkTaskView } from "./work-link.js"
import type { RequirementProjects } from "./requirement-projects.js"
import { changedGoverning, type RequirementContextStatus, type RequirementLookup } from "./requirement-context.js"
import { applyPostReadingLookup } from "./requirement-reading.js"
import { Store } from "../store/types.js"
import { consumePassiveExpiryNotices, expireIdleNoReplyDefaults, expireNoReplyOnSessionEnd, type ExpiredNoReplyItem, type ExpireNoReplyOptions } from "./no-reply-expiry.js"
import { concludeSubagentOpenRequests as concludeSubagentOpenRequestsOf, type ConcludedSubagentRequest, type SubagentConclusionTrigger } from "./subagent-session.js"
import { concludeUnvalidatedOnSessionEnd as concludeUnvalidatedOnSessionEndOf } from "./unvalidated-session-end.js"
import type { AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { reportWrittenRecord } from "../logging/outcome-line.js"
import { refusalMessage } from "../logging/refusal-message.js"
import { RequestLifecycle } from "./request-lifecycle.js"
import { checkScopeOf, type ScopeCheckParams, type ScopeCheckResult } from "./scope-check.js"

export type { DecisionInput, LiftHoldInput, ReadingRequestInput, RecordReadingInput } from "./engine-inputs.js"
export { SCOPE_EXEMPT_PREFIXES } from "./scope-check.js"
export type { ScopeAdvisory, ScopeCheckResult, ScopeConflict } from "./scope-check.js"
export type { OpenRequestView } from "./view_engine.js"

/** The reason a bulk close carries when the caller names none. */
const DEFAULT_CLOSE_REASON = "closed"

/**
 * Pure domain engine of request-contract-attorney.
 *
 * Owns the 1:n message/request lifecycle, all seven operations, gate evaluation,
 * cross-session scope checking, and commit-conclusion bridging.
 */
export class RequestContractEngine extends RequestLifecycle {
  /** The work items the session works on; absent when the engine holds the records only. */
  protected readonly work?: WorkLinkPort

  /**
   * The engine of the contract over the records of one store.
   *
   * The work linker and the Reqcoon projects are optional: an engine without them holds the
   * records of the sessions and nothing else.
   */
  constructor(store: Store, work?: WorkLinkPort, projects?: RequirementProjects, lookup?: RequirementLookup) {
    super(store, work ? new WorkLinker(work) : undefined, projects, lookup)
    this.work = work
  }

  /**
   * The requirement context of the task the session holds the claim on, with its freshness.
   *
   * The context says which requirements govern the work of the session, and the freshness says
   * whether their wording still is the wording the context was taken from (SRQ-RIZ-075).
   */
  async claimedRequirementContext(session: string): Promise<RequirementContextStatus | undefined> {
    const context = (await this.claimedTask(session))?.requirementContext
    if (!context) return undefined
    const ids = (context.governing ?? []).map((entry) => entry.id)
    if (ids.length === 0) return { context, changed: [], checked: true }
    const hashes = await this.lookup?.textHashesOf(session, ids)
    if (!hashes) return { context, changed: [], checked: false }
    return { context, changed: changedGoverning(context, hashes).map((entry) => entry.id), checked: true }
  }

  /** The claimed task identity and project of the session, if any. */
  async claimedTaskSummary(session: string): Promise<{ readonly id: string; readonly project?: string } | undefined> {
    const task = await this.claimedTask(session)
    if (!task) return undefined
    return { id: task.id, ...(task.project ? { project: task.project } : {}) }
  }

  /**
   * Record a post-reading requirement lookup on active open requests of the governing message
   * and on any linked or claimed task, and renew the hashes of the shown requirements in the session (SRQ-RAT-187).
   */
  async recordPostReadingLookup(params: {
    session: string
    lookup: RequirementQuery
    shownIds?: readonly string[]
    textHashesOf?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string> | undefined>
  }): Promise<boolean> {
    const fetchHashes = params.textHashesOf
      ?? (this.lookup ? (ids: readonly string[]) => this.lookup!.textHashesOf(params.session, ids) : undefined)
    return await applyPostReadingLookup({
      session: params.session,
      lookup: params.lookup,
      shownIds: params.shownIds,
      record: await this.governingRecord(params.session),
      sessionRecords: await this.viewSession(params.session),
      claimed: await this.claimedTask(params.session),
      work: this.work,
      textHashesOf: fetchHashes,
      changeRecord: (recordId, mutate) => this.changeRecord(recordId, mutate),
    })
  }

  /** The task the session holds the claim on. */
  private async claimedTask(session: string): Promise<WorkTaskView | undefined> {
    if (!this.work) return undefined
    try {
      const tasks = await this.work.listTasks({
        claimSession: session,
        statuses: ["ongoing", "open", "blocked"],
      })
      return tasks.find((task) => task.claim?.sessionId === session)
    } catch {
      return undefined
    }
  }

  /**
   * Record the message of a prompt in state `reading` (SRQ-RAT-176).
   *
   * Every prompt is on record with its index in the session. A message that becomes the
   * governing message carries the judgement-needed requests of the session that have no
   * decision (SRQ-RAT-126); a prompt of origin `program` carries nothing, since the governing
   * message stays the one it was (SRQ-RAT-177).
   *
   * A prompt with no text is refused: a message without a prompt has nothing to answer.
   */
  async recordPrompt(params: {
    session: string
    prompt: string
    repo?: string
    branch?: string
    repoCommon?: string
    when?: Date
    origin?: MessageOrigin
    ide?: string
    fields?: Record<string, unknown>
    sources?: Record<string, MessageFieldSource>
    expireOptions?: ExpireNoReplyOptions
  }): Promise<MessageRecord> {
    const text = params.prompt.trim()
    if (text.length === 0) {
      throw new Error(
        refusalMessage({
          verdict: `ERROR: the prompt of the session ${params.session} is empty - the prompt is not recorded.`,
          cause: `The prompt was received as ${JSON.stringify(params.prompt)} (${params.prompt.length} characters).`,
          wayOut: `  rattorney request prompt --session ${params.session} --text "<prompt>" (the field "prompt" of the tool read_request)`,
        }),
      )
    }

    let when = params.when ?? new Date()
    if (params.origin !== "program") {
      await this.expireNoReplyDefaults({ session: params.session, nowMs: when.getTime(), ...params.expireOptions })
    }
    const existing = await this.store.listMessagesBySession(params.session)
    let stamp = makeStamp(when)
    // Guarantee strictly increasing stamps within a session even within the same millisecond.
    if (existing.length > 0 && stamp <= existing[existing.length - 1].stamp) {
      when = new Date(Date.parse(existing[existing.length - 1].received) + 1)
      stamp = makeStamp(when)
    }

    const now = when.toISOString()
    const governs = params.origin !== "program" || !existing.some(canGovern)
    const carried = governs ? undecidedJudgements(existing) : []
    const record: MessageRecord = {
      id: makeMessageId(stamp, params.session),
      schemaVersion: RECORD_SCHEMA_VERSION,
      type: "message",
      session: params.session,
      // The optional fields are written when the caller gave a value: `undefined` means "not
      // given", and a value that was given is written as it was given.
      ...(params.repo !== undefined ? { repo: params.repo } : {}),
      ...(params.branch !== undefined ? { branch: params.branch } : {}),
      ...(params.repoCommon !== undefined ? { repoCommon: params.repoCommon } : {}),
      received: now,
      stamp,
      state: STATE_READING,
      prompt: text,
      index: existing.length + 1,
      ...(params.origin !== undefined ? { origin: params.origin } : {}),
      ...(params.ide !== undefined ? { ide: params.ide } : {}),
      ...(params.fields !== undefined ? { fields: params.fields } : {}),
      ...(params.sources !== undefined ? { sources: params.sources } : {}),
      ...(carried.length > 0 ? { carried } : {}),
      requests: [],
      updatedAt: now,
    }
    const written = await this.store.putMessage(record)
    reportWrittenRecord(written.id)
    return written
  }

  /** Tool 4: bulk-conclude requests across sessions. */
  async closeRequests(params: {
    requestIds: string[]
    kind: "accepted" | "superseded"
    reason?: string
  }): Promise<{ closed: string[]; missing: string[] }> {
    const closed: string[] = []
    const missing: string[] = []
    const now = new Date().toISOString()

    for (const rawId of params.requestIds) {
      const resolved = await resolveRequestRecord(this.store, rawId)
      if (!resolved) {
        missing.push(rawId)
        continue
      }
      const { record, requestId: id } = resolved
      let applied = false
      await this.changeRecord(record.id, (fresh) => {
        const req = fresh.requests.find((r) => r.id === id)
        if (!req) return false
        recordDecision(req, {
          request: id,
          kind: params.kind,
          at: now,
          ...(params.reason !== undefined ? { reason: params.reason } : { reason: DEFAULT_CLOSE_REASON }),
        })
        applied = true
        return true
      })
      if (applied) closed.push(id)
      else missing.push(rawId)
    }

    return { closed, missing }
  }

  /**
   * Record the final assistant response at turn idle.
   *
   * A turn that ended without a text has no response: nothing is written to the record, and
   * the requests of the turn are marked unconfirmed by `markUnconfirmed`.
   */
  async recordResponse(params: { session: string; response: string }): Promise<MessageRecord | undefined> {
    const text = params.response.trim()
    if (text.length === 0) return undefined
    const record = await this.currentRecord(params.session)
    if (!record) return undefined
    return await this.changeRecord(record.id, (fresh) => {
      if (fresh.response === text) return false
      fresh.response = text
      return true
    })
  }

  /** Mark unanswered/unvalidated open requests as `unconfirmed` when a turn ends without a response. */
  async markUnconfirmed(session: string): Promise<void> {
    const record = await this.currentRecord(session)
    // A record that holds a response has an answer, even an empty one: the requests of a turn
    // that answered are not unconfirmed.
    if (!record || record.response !== undefined) return
    await this.changeRecord(record.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (req.decision || req.validation || hasAwaitingQuestions(req)) continue
        if (req.state === REQUEST_UNCONFIRMED) continue
        req.state = REQUEST_UNCONFIRMED
        changed = true
      }
      return changed
    })
  }

  /** Reopen any `unconfirmed` requests when active work resumes on the session. */
  async reopenUnconfirmed(session: string): Promise<void> {
    const record = await this.currentRecord(session)
    if (!record) return
    if (!record.requests.some((req) => req.state === REQUEST_UNCONFIRMED && !req.decision && !req.validation)) {
      return
    }
    await this.changeRecord(record.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (req.state !== REQUEST_UNCONFIRMED || req.decision || req.validation) continue
        req.state = REQUEST_OPEN
        changed = true
      }
      return changed
    })
  }

  /** Record that a turn ended prematurely (aborted or failed) without an assistant answer. */
  async markInterrupted(session: string, outcome: string, reason: string): Promise<MessageRecord | undefined> {
    const record = await this.currentRecord(session)
    if (!record) return undefined
    const now = new Date().toISOString()
    return await this.changeRecord(record.id, (fresh) => {
      fresh.interrupted = { outcome, reason, at: now }
      return true
    })
  }

  /**
   * Record file paths mutated by a session on its current record (for scope enforcement).
   *
   * The paths of parallel write calls are merged into the record as it is now: the merge of
   * one call never overwrites the merge of another one.
   */
  async recordWrittenPaths(session: string, repoRelativePaths: string[]): Promise<void> {
    if (repoRelativePaths.length === 0) return
    const record = await this.currentRecord(session)
    if (!record) return
    await this.changeRecord(record.id, (fresh) => {
      const set = new Set(fresh.paths ?? [])
      let changed = false
      for (const p of repoRelativePaths) {
        if (!set.has(p)) {
          set.add(p)
          changed = true
        }
      }
      if (!changed) return false
      fresh.paths = [...set].sort()
      return true
    })
  }

  /**
   * Commit-bridge conclusion: a commit approved by the user concludes its validated request.
   *
   * The commit of the agent is not the decision of the developer (D13): a request that waits for his
   * judgement keeps its place on the list of open requests - the commit is a fact about the
   * work and is linked to the work item, nothing more.
   */
  async concludeByCommit(params: {
    requestId: string
    sessionId: string
    commitSha: string
  }): Promise<boolean> {
    const record = await this.store.findMessageByRequestId(params.requestId)
    if (!record || record.session !== params.sessionId) return false
    const now = new Date().toISOString()
    let conclusion: CommitConclusion | undefined
    await this.changeRecord(record.id, (fresh) => {
      conclusion = readCommitConclusion(fresh, params.requestId, params.commitSha, now)
      const decision = conclusion?.decision
      if (!decision) return false
      const req = fresh.requests.find((r) => r.id === params.requestId)
      if (!req) return false
      recordDecision(req, decision)
      return true
    })
    if (!conclusion) return false
    // The commit is a fact about the work: it is appended to the work items, nothing is closed.
    await this.linker?.linkCommit({
      session: params.sessionId,
      commitSha: params.commitSha,
      taskId: conclusion.request.reading?.taskId,
      incidentId: conclusion.request.reading?.incidentId,
    })
    return conclusion.decision !== undefined
  }

  /** Tool 5: view all records of one session. */
  async viewSession(session: string): Promise<MessageRecord[]> { return await viewSessionOf(this.store, session) }
  /** Tool 6: view a request and its continuation chain across messages/sessions. */
  async viewThread(requestId: string): Promise<Array<{ recordId: string; session: string; request: RequestEntry }>> {
    const resolved = await resolveRequestRecord(this.store, requestId)
    return await viewThreadOf(this.store, resolved?.requestId ?? requestId)
  }

  /** Lazily expire due `afterHours` no-reply defaults while sessions are not busy (`SRQ-RAT-217`). */
  async expireNoReplyDefaults(options?: ExpireNoReplyOptions): Promise<ExpiredNoReplyItem[]> {
    return await expireIdleNoReplyDefaults({ store: this.store, changeRecord: (id, m) => this.changeRecord(id, m), options })
  }
  /** Conclude open requests armed with `onSessionEnd` when the session closes cleanly (`SRQ-RAT-217`). */
  async expireSessionNoReplyDefaults(session: string, nowMs?: number): Promise<ExpiredNoReplyItem[]> {
    return await expireNoReplyOnSessionEnd({ store: this.store, changeRecord: (id, m) => this.changeRecord(id, m), session, nowMs })
  }
  /** Conclude remaining open unvalidated requests of a confirmed subagent session (`SRQ-RAT-227`). */
  async concludeSubagentOpenRequests(params: { session: string; parentSessionId?: string; trigger: SubagentConclusionTrigger; nowMs?: number }): Promise<ConcludedSubagentRequest[]> {
    return await concludeSubagentOpenRequestsOf({ store: this.store, changeRecord: (id, m) => this.changeRecord(id, m), ...params })
  }
  /** Conclude open unvalidated non-question requests on permanent session close without `sendProgramPrompt` (`SRQ-RAT-228`). */
  async concludeUnvalidatedOnSessionEnd(params: { session: string; ide: AgenticIde; reason?: string; nowMs?: number }): Promise<ExpiredNoReplyItem[]> {
    return await concludeUnvalidatedOnSessionEndOf({ store: this.store, changeRecord: (id, m) => this.changeRecord(id, m), ...params })
  }
  /** Collect and mark noticed any passive expiry decisions for the session's next prompt (`SRQ-RAT-217`). */
  async consumeNoReplyNotices(session: string, nowIso?: string): Promise<ExpiredNoReplyItem[]> {
    return await consumePassiveExpiryNotices({ store: this.store, changeRecord: (id, m) => this.changeRecord(id, m), session, nowIso })
  }
  /** Tool 7: view all requests currently in flight (evaluating due idle no-reply defaults first). */
  async viewOpen(session?: string, expireOptions?: ExpireNoReplyOptions): Promise<OpenRequestView[]> {
    await this.expireNoReplyDefaults({ ...(session !== undefined ? { session } : {}), ...expireOptions })
    return await viewOpenOf(this.store, session)
  }

  /** Evaluate the request-contract write gate for a tool call. */
  async checkGate(params: { session: string; tool: string; input: Record<string, unknown>; toolStyle?: "cli" | "tools"; cwd?: string; repoRoot?: string }): Promise<GateResult> {
    // The gate follows the governing message: a prompt of a program leaves it as it was (SRQ-RAT-002).
    const records = governingCandidates(await this.store.listMessagesBySession(params.session))
    const record = records[records.length - 1]
    return decideWriteGate({ record, earlierRecords: records.slice(0, -1), tool: params.tool, input: params.input, toolStyle: params.toolStyle ?? "cli", cwd: params.cwd, repoRoot: params.repoRoot })
  }

  /** Cross-session scope check (used by both the live plugin gate and the git `pre-commit` hook). */
  async checkScope(params: ScopeCheckParams): Promise<ScopeCheckResult> {
    return await checkScopeOf(this.store, params)
  }
}
