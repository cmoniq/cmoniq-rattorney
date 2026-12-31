import { makeRequestId, type AnyValidationVerdict, type MessageReading, type MessageRecord, type OpenHoldSummary, type QuestionResolution, type RequestEntry, type RequestReading } from "./model.js"
import { REQUEST_OPEN } from "./states.js"
import { requestLandmarkFields } from "./request-landmarks.js"
import { normalizeRequirementRefs } from "./requirement-refs.js"
import { requirementIdsOf, type RequirementLookup } from "./requirement-context.js"
import { type GateRequest } from "./requirement-gate.js"
import { checkRequirementContexts, conceptIdsOf, continuedContextOf, readingTextOf } from "./requirement-reading.js"
import { recordQuestionOf } from "./request-question.js"
import { recordValidation as recordValidationOf } from "./request-validation.js"
import { checkReadingInputs } from "./input-checks.js"
import { consumePassiveExpiryNotices, expireIdleNoReplyDefaults, formatPassiveExpiryNotice } from "./no-reply-expiry.js"
import { describeViolations, type InputViolation } from "./input-patterns.js"
import { addRequestHold as addRequestHoldOf, applyPlannedHoldLifts, buildInitialRequestHolds, collectRelevantOpenHolds, formatLiftedHoldsReadingLine, formatOpenHoldsReadingLine, liftRequestHold as liftRequestHoldOf, listRequestHolds as listRequestHoldsOf, planReadingLiftHolds, type AddRequestHoldParams, type AddRequestHoldResult, type LiftRequestHoldParams, type LiftRequestHoldResult, type LiftedHoldSummary, type ListedRequestHold } from "./request-holds.js"
import type { RequirementProjects } from "./requirement-projects.js"
import { parseMood, validateAmbiguity } from "./reading-input.js"
import { resolutionsOfReading, resolveOpenQuestions } from "./questions.js"
import { mutateMessageRecord } from "./record-mutation.js"
import { RecordQueue } from "./record-queue.js"
import { acceptLaterReadings, applyExplicitDecisions, carriedNote, supersedeContinuedRequests } from "./request-decisions.js"
import { governingOf, latestOpenRecord } from "./target-record.js"
import { WorkLinker, type WorkTaskView } from "./work-link.js"
import { Store } from "../store/types.js"
import { type RecordReadingInput } from "./engine-inputs.js"
import { getLogger } from "../logging/logger.js"
import { REQUIREMENT_CONTEXT_UNCHECKED } from "../logging/events.js"

/**
 * The reading half of the request lifecycle: the records, the questions and the validations.
 *
 * The engine that owns the whole lifecycle derives from it, so that the writing of a
 * record has one place.
 */
export class RequestLifecycle {
  /** The store the records live in. */
  protected readonly store: Store
  /** The link to the work items; absent when no work engine is wired in. */
  protected readonly linker?: WorkLinker
  /** The writers of one record wait for the writer before them. */
  protected readonly queue = new RecordQueue()
  /** The Reqcoon projects of the workspace; absent when the workspace registers none. */
  protected readonly projects?: RequirementProjects
  /** The answers of the workspace about the requirements; absent when the feature is off. */
  protected readonly lookup?: RequirementLookup

  constructor(store: Store, linker?: WorkLinker, projects?: RequirementProjects, lookup?: RequirementLookup) {
    this.store = store
    this.linker = linker
    this.projects = projects
    this.lookup = lookup
  }

  /**
   * Change a record and write it back under the guard of the store.
   *
   * The queue lets the writers of one record run one after the other inside this process -
   * the parallel write calls of a session would otherwise read the same record and lose
   * each other's paths. The store checks the revision of the document, so a writer of
   * another process cannot overwrite the change either.
   */
  protected async changeRecord(
    recordId: string,
    mutate: (record: MessageRecord) => boolean,
  ): Promise<MessageRecord | undefined> {
    return await this.queue.run(recordId, () => mutateMessageRecord(this.store, recordId, mutate))
  }

  /** Latest open (non-closed) message record among the governing candidates of a session, if any. */
  async currentRecord(session: string): Promise<MessageRecord | undefined> {
    return await latestOpenRecord(this.store, session)
  }

  /** The governing message of a session, open or closed (SRQ-RAT-177). */
  async governingRecord(session: string): Promise<MessageRecord | undefined> {
    return governingOf(await this.store.listMessagesBySession(session))
  }

  /** Tool 1: record the agent's reading of the current message and decisions on earlier open requests. */
  async recordReading(input: RecordReadingInput): Promise<{
    ok: boolean
    message: string
    record?: MessageRecord
    raisedIds?: string[]
    appliedDecisions?: string[]
    openHolds?: OpenHoldSummary[]
    liftedHolds?: LiftedHoldSummary[]
    violations?: InputViolation[]
  }> {
    // The reading belongs to the governing message. A record of an earlier message can still
    // be open (a request waits for the answer to a question), and it must not catch the
    // reading of the message that is read now; a prompt of a program is never read.
    const record = await this.governingRecord(input.session)
    if (!record) {
      return { ok: false, message: "No open message record for this session." }
    }

    if (record.requests.length > 0) {
      return { ok: false, message: `The reading of this message is on record already (${record.id}).` }
    }

    // Every value of the call is checked before anything is written: a call with one value
    // that breaks a rule of the specification is refused whole, and the refusal names every
    // broken value of the call at once. Checking before `parseMood` also ensures a malformed
    // `mood` on a `program` prompt receives the origin refusal directly instead of format advice.
    const violations = checkReadingInputs(input, this.projects, record.origin)
    if (violations.length > 0) {
      return {
        ok: false,
        message: `Reading rejected: ${violations.length} value(s) break the input specification.\n${describeViolations(violations)}`,
        violations,
      }
    }

    const mood = parseMood(input.mood)
    if (mood.invalid.length > 0) {
      return {
        ok: false,
        message: `Invalid mood entries (${mood.invalid.join(", ")}). Each mood entry must be {"target": "...", "sentiment": "..."}.`,
      }
    }

    // Pre-validate every `liftHolds[]` entry before any mutation so errors refuse the reading whole.
    const liftPlan = await planReadingLiftHolds(this.store, record, input.liftHolds)
    if (!liftPlan.ok) return { ok: false, message: liftPlan.message, violations: [...liftPlan.violations] }
    const now = new Date().toISOString()
    const raised: RequestEntry[] = []
    /** The work items of the raised requests - mirrored back once the reading is stored. */
    const links: Array<{ requestId: string; taskId?: string; incidentId?: string; task?: WorkTaskView }> = []
    /** The requests of the reading, as the requirement gate sees them. */
    const gateRequests: GateRequest[] = []
    for (const [idx, rawReq] of (input.requests ?? []).entries()) {
      const amb = validateAmbiguity(rawReq.ambiguity)
      if (amb.error) return { ok: false, message: `Request #${idx + 1}: ${amb.error}` }
      const reqs = normalizeRequirementRefs(rawReq.requirements, this.projects)
      if (!reqs.ok) {
        return {
          ok: false,
          message: `Request #${idx + 1}: ${describeViolations(reqs.violations)}`,
          violations: reqs.violations,
        }
      }
      const cleanTitle = typeof rawReq.title === "string" ? rawReq.title.replace(/\s+/g, " ").trim() : ""
      const requestId = makeRequestId(record.stamp, record.requests.length + idx + 1)

      // The work item of the request: the task the session holds, the task the agent names,
      // or none at all - a request that belongs to no task is a legitimate answer.
      const resolved = this.linker
        ? await this.linker.resolve({
            session: input.session,
            requestedTaskId: rawReq.taskId,
            requestedIncidentId: rawReq.incidentId,
            explicitRequirements: reqs.requirements,
          })
        : undefined
      const link = resolved?.link ?? {}

      // The gate needs the context that the request may inherit: the one of the task it
      // belongs to and the one of the request it continues (SRQ-RAT-187).
      gateRequests.push({
        index: idx + 1,
        ...(cleanTitle ? { title: cleanTitle } : {}),
        cited: requirementIdsOf(reqs.requirements),
        named: conceptIdsOf(rawReq.concepts),
        taskContext: resolved?.task?.requirementContext,
        continuedContext: await continuedContextOf(this.store, rawReq.continues),
        text: readingTextOf(rawReq, input.facts),
      })

      const reading: RequestReading = {
        ...(cleanTitle ? { title: cleanTitle } : {}),
        ...(rawReq["requested-action"]?.trim() ? { "requested-action": rawReq["requested-action"].trim() } : {}),
        ...(rawReq["expected-result"]?.trim() ? { "expected-result": rawReq["expected-result"].trim() } : {}),
        ...(rawReq["higher-goal"]?.trim() ? { "higher-goal": rawReq["higher-goal"].trim() } : {}),
        ...(amb.ambiguity ? { ambiguity: amb.ambiguity } : {}),
        // The cited requirements land on the reading; the linker decides whether they are
        // explicit or inherited from the task of the session (and flags the inherited ones).
        ...(reqs.requirements ? { requirements: reqs.requirements } : {}),
        ...(link.requirements ? { requirements: link.requirements } : {}),
        ...(link.taskId ? { taskId: link.taskId } : {}),
        ...(link.incidentId ? { incidentId: link.incidentId } : {}),
        ...(link.inherited ? { inherited: link.inherited } : {}),
      }

      const landmark = await requestLandmarkFields(rawReq.continues, (id) => this.store.findMessageByRequestId(id))
      if (!landmark.ok) return { ok: false, message: `Request #${idx + 1}: ${landmark.message}` }
      const initialHolds = buildInitialRequestHolds(rawReq.holds, now)
      raised.push({ id: requestId, ...landmark.fields, reading, ...(initialHolds ? { holds: initialHolds } : {}), state: REQUEST_OPEN })
      if (link.taskId || link.incidentId) {
        links.push({ requestId, taskId: link.taskId, incidentId: link.incidentId, task: resolved?.task })
      }
    }

    // The requirement gate runs after the link is resolved: only then is known which task the
    // request belongs to, and only then can the context of the task be inherited (SRQ-RAT-188).
    const verdict = await checkRequirementContexts({
      session: input.session,
      requests: gateRequests,
      lookup: this.lookup,
    })
    if (!verdict.ok) {
      return { ok: false, message: verdict.message ?? "The reading is not on record." }
    }
    for (const [position, request] of raised.entries()) {
      const context = verdict.contexts[position]
      const reading = request.reading
      if (context && reading) reading.requirementContext = context
    }
    const contextsByRequest = new Map(raised.map((request, position) => [request.id, verdict.contexts[position]]))
    if (verdict.unchecked.length > 0) {
      getLogger().warn(
        `The requirement context of request(s) ${verdict.unchecked.join(", ")} was not checked - reqcoon did not answer the text hashes.`,
        { event: REQUIREMENT_CONTEXT_UNCHECKED, session: input.session, requests: verdict.unchecked },
      )
    }

    const chatText = typeof input.chat === "string" ? input.chat.trim() : ""
    const chatOnRecord = Boolean(record.message?.chat?.trim())
    if (chatOnRecord && raised.length === 0) {
      return { ok: false, message: `The reading of this message is on record already (${record.id}).` }
    }

    // Apply explicit decisions and auto-supersede continued blocked parents before question
    // resolution clears `awaiting` (keeping `judgement-needed` requests carried per SRQ-RAT-126).
    const changeRecord = (recordId: string, mutate: (fresh: MessageRecord) => boolean) =>
      this.changeRecord(recordId, mutate)
    const applied = await applyExplicitDecisions({
      store: this.store,
      changeRecord,
      session: input.session,
      decisions: input.decisions,
      at: now,
    })
    const continuedSuperseded = await supersedeContinuedRequests({
      store: this.store,
      changeRecord,
      session: input.session,
      currentRecordId: record.id,
      requests: input.requests,
      applied,
      at: now,
    })

    // The resolution of a blocking question is the agent's record (D25): the reading that
    // decides about the request, or that continues it with the answer, resolves it.
    await this.resolveQuestions(resolutionsOfReading(input), now)

    if (raised.length === 0 && !chatText && applied.length === 0 && liftPlan.plans.length === 0) {
      return {
        ok: false,
        message: 'Reading rejected: provide at least one request in "requests", a "chat" shortcut line, "decisions", or "liftHolds".',
      }
    }

    const liftedHolds = await applyPlannedHoldLifts(changeRecord, liftPlan.plans, now)

    // The unmentioned open requests of earlier messages of the session are accepted and marked -
    // except on a chat-only reading, which raises no work and must not silently settle in-flight
    // requests (explicit decisions above still apply), and except requests with an open blocking
    // question (D19, D25, D30), an unasked blocking ambiguity, or a judgement-needed verdict
    // (SRQ-RAT-126).
    const decidedSoFar = [...applied, ...continuedSuperseded]
    const isChatOnly = Boolean(chatText) && raised.length === 0
    const sessionRecords = await this.store.listMessagesBySession(input.session)
    const accepted: string[] = []
    if (!isChatOnly) {
      for (const earlier of sessionRecords) {
        if (earlier.id === record.id) continue
        let decided: string[] = []
        await this.changeRecord(earlier.id, (fresh) => (decided = acceptLaterReadings(fresh, decidedSoFar, now)).length > 0)
        accepted.push(...decided)
      }
    }

    // The reading lands on the freshest record: the requests of a parallel writer stay on it.
    let refusal: string | undefined
    const saved = await this.changeRecord(record.id, (fresh) => {
      if (fresh.requests.length > 0) {
        refusal = `The reading of this message is on record already (${fresh.id}).`
        return false
      }
      const reading: MessageReading = { ...(fresh.message ?? {}) }
      if (input.facts?.trim()) reading.facts = input.facts.trim()
      if (input["self-disclosure"]?.trim()) reading["self-disclosure"] = input["self-disclosure"].trim()
      if (mood.valid.length > 0) reading.mood = mood.valid
      if (chatText && raised.length === 0) reading.chat = chatText
      if (raised.length > 0) delete reading.chat
      fresh.message = reading
      fresh.requests = [...fresh.requests, ...raised]
      return true
    })
    if (refusal || !saved) {
      return { ok: false, message: refusal ?? `The record ${record.id} is gone.` }
    }

    // Mirror the requests onto the work items they belong to and keep the claimed lease alive.
    for (const link of links) {
      await this.linker?.linkRequest({
        session: input.session,
        requestId: link.requestId,
        taskId: link.taskId,
        incidentId: link.incidentId,
        task: link.task,
        requirementContext: contextsByRequest.get(link.requestId),
      })
    }

    const warning = verdict?.warnings.length ? ` ${verdict.warnings.join(" ")}` : ""
    const expiredNotices = await consumePassiveExpiryNotices({ store: this.store, changeRecord, session: input.session, nowIso: now })
    const expiryNote = formatPassiveExpiryNotice(expiredNotices)
    const freshSessionRecords = await this.store.listMessagesBySession(input.session)
    const openHolds = await collectRelevantOpenHolds(this.store, freshSessionRecords, saved)
    const extraLines = [expiryNote, formatLiftedHoldsReadingLine(liftedHolds), formatOpenHoldsReadingLine(openHolds)].filter(Boolean)
    return {
      ok: true,
      message: `The reading is on record in ${saved.id} (state=${saved.state}, requests=${raised.length}, decisions=${applied.length}).${carriedNote(saved, sessionRecords)}${warning}${extraLines.length > 0 ? `\n${extraLines.join("\n")}` : ""}`,
      record: saved,
      raisedIds: raised.map((r) => r.id),
      appliedDecisions: [...applied, ...continuedSuperseded, ...accepted],
      ...(openHolds.length > 0 ? { openHolds } : {}),
      ...(liftedHolds.length > 0 ? { liftedHolds } : {}),
    }
  }

  /** Record an `open` request hold on an existing request (`SRQ-RAT-226`). */
  async addRequestHold(params: AddRequestHoldParams): Promise<AddRequestHoldResult> {
    return await addRequestHoldOf({ store: this.store, changeRecord: (id, fn) => this.changeRecord(id, fn) }, params)
  }

  /** Lift an `open` request hold with verified provenance (`SRQ-RAT-226`). */
  async liftRequestHold(params: LiftRequestHoldParams): Promise<LiftRequestHoldResult> {
    return await liftRequestHoldOf({ store: this.store, changeRecord: (id, fn) => this.changeRecord(id, fn) }, params)
  }

  /** List stored request holds filtered by optional session, task, and open/all state (`SRQ-RAT-226`). */
  async listRequestHolds(options: { readonly session?: string; readonly taskId?: string; readonly includeAll?: boolean } = {}): Promise<{ readonly ok: true; readonly holds: ListedRequestHold[] } | { readonly ok: false; readonly message: string }> {
    return await listRequestHoldsOf(this.store, options)
  }

  /** Collect every `open` request hold relevant to a governing message (`SRQ-RAT-226`, `SRQ-RAT-209`). */
  async collectRelevantOpenHolds(current: MessageRecord, sessionRecords?: readonly MessageRecord[]): Promise<OpenHoldSummary[]> {
    return await collectRelevantOpenHolds(this.store, sessionRecords ?? (await this.store.listMessagesBySession(current.session)), current)
  }

  /** Tool 2: record one or more blocking clarification questions awaiting user answer on a request. */
  async recordQuestion(params: {
    session: string
    question?: string
    questions?: string[]
    requestId?: string
    blockedPaths?: unknown
    onNoReply?: unknown
  }): Promise<{
    ok: boolean
    message: string
    record?: MessageRecord
    questions?: string[]
    blockedPaths?: string[]
    requestId?: string
    violations?: InputViolation[]
  }> {
    return await recordQuestionOf({ store: this.store, changeRecord: (id, fn) => this.changeRecord(id, fn), ...params })
  }

  /** Tool 3: record the agent's validation (with observed evidence) for one request. */
  async recordValidation(params: {
    session: string
    requestId?: string
    verdict: AnyValidationVerdict
    expectedResult?: string
    evidence?: string
    validatedTree?: string
    validatedPaths?: string[]
    onNoReply?: unknown
  }): Promise<{ ok: boolean; message: string; record?: MessageRecord; requestId?: string }> {
    const changeRecord = (recordId: string, mutate: (fresh: MessageRecord) => boolean) => this.changeRecord(recordId, mutate)
    await expireIdleNoReplyDefaults({ store: this.store, changeRecord, options: { session: params.session } })
    return await recordValidationOf({ store: this.store, linker: this.linker, changeRecord, ...params })
  }

  /** Record the resolution of open questions that a reading names (D25). */
  private async resolveQuestions(resolutions: Array<{ requestId: string; resolution: QuestionResolution }>, at: string): Promise<void> {
    for (const { requestId, resolution } of resolutions) {
      const record = await this.store.findMessageByRequestId(requestId)
      if (!record) continue
      await this.changeRecord(record.id, (fresh) => {
        const req = fresh.requests.find((r) => r.id === requestId)
        return req ? resolveOpenQuestions(req, resolution, at) : false
      })
    }
  }
}
