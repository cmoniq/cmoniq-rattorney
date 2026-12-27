import { hasAwaitingQuestions, makeRequestId, questionsOfRequest, type AnyValidationVerdict, type MessageReading, type MessageRecord, type QuestionResolution, type RequestEntry, type RequestReading } from "./model.js"
import { REQUEST_ACCEPTED, REQUEST_OPEN, REQUEST_UNCONFIRMED } from "./states.js"
import { requestLandmarkFields } from "./request-landmarks.js"
import { normalizeRequirementRefs } from "./requirement-refs.js"
import { requirementIdsOf, type RequirementLookup } from "./requirement-context.js"
import { type GateRequest } from "./requirement-gate.js"
import { checkRequirementContexts, conceptIdsOf, continuedContextOf, readingTextOf } from "./requirement-reading.js"
import { recordValidation as recordValidationOf } from "./request-validation.js"
import { checkReadingInputs } from "./input-checks.js"
import { describeViolations, type InputViolation } from "./input-patterns.js"
import type { RequirementProjects } from "./requirement-projects.js"
import { parseMood, validateAmbiguity } from "./reading-input.js"
import { recordAskedQuestion, resolutionsOfReading, resolveOpenQuestions } from "./questions.js"
import { mutateMessageRecord } from "./record-mutation.js"
import { RecordQueue } from "./record-queue.js"
import { acceptLaterReadings, carriedNote, carriedRefusal, recordDecision } from "./request-decisions.js"
import { findTargetRecord, governingOf, latestOpenRecord } from "./target-record.js"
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
      raised.push({ id: requestId, ...landmark.fields, reading, state: REQUEST_OPEN })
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

    // Apply explicit decisions on open requests of earlier messages in this session.
    const applied: string[] = []
    const now = new Date().toISOString()
    for (const decision of input.decisions ?? []) {
      const id = decision.request?.trim()
      if (!id || (decision.kind !== "accepted" && decision.kind !== "superseded")) continue
      const targetRecord = await this.store.findMessageByRequestId(id)
      if (!targetRecord || targetRecord.session !== input.session) continue
      const targetReq = targetRecord.requests.find((r) => r.id === id)
      if (!targetReq) continue
      const landed = await this.changeRecord(targetRecord.id, (fresh) => {
        const req = fresh.requests.find((r) => r.id === id)
        if (!req) return false
        recordDecision(req, { request: id, kind: decision.kind, at: now, reason: "mentioned" })
        return true
      })
      if (landed) applied.push(id)
    }

    // The resolution of a blocking question is the agent's record (D25): the reading that
    // decides about the request, or that continues it with the answer, resolves it.
    await this.resolveQuestions(resolutionsOfReading(input), now)

    if (raised.length === 0 && !chatText && applied.length === 0) {
      return {
        ok: false,
        message: 'Reading rejected: provide at least one request in "requests", a "chat" shortcut line, or "decisions".',
      }
    }

    // The unmentioned open requests of earlier messages of the session are accepted and marked -
    // except on a chat-only reading, which raises no work and must not silently settle in-flight
    // requests (explicit decisions above still apply), and except requests with an open blocking
    // question (D19, D25, D30), an unasked blocking ambiguity, or a judgement-needed verdict
    // (SRQ-RAT-126).
    const isChatOnly = Boolean(chatText) && raised.length === 0
    const sessionRecords = await this.store.listMessagesBySession(input.session)
    const accepted: string[] = []
    if (!isChatOnly) {
      for (const earlier of sessionRecords) {
        if (earlier.id === record.id) continue
        let decided: string[] = []
        await this.changeRecord(earlier.id, (fresh) => (decided = acceptLaterReadings(fresh, applied, now)).length > 0)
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
    return {
      ok: true,
      message: `The reading is on record in ${saved.id} (state=${saved.state}, requests=${raised.length}, decisions=${applied.length}).${carriedNote(saved, sessionRecords)}${warning}`,
      record: saved,
      raisedIds: raised.map((r) => r.id),
      appliedDecisions: [...applied, ...accepted],
    }
  }

  /** Tool 2: record one or more blocking clarification questions awaiting user answer on a request. */
  async recordQuestion(params: {
    session: string
    question?: string
    questions?: string[]
    requestId?: string
  }): Promise<{ ok: boolean; message: string; record?: MessageRecord; questions?: string[]; requestId?: string }> {
    const incoming: string[] = []
    if (Array.isArray(params.questions)) {
      for (const q of params.questions) {
        if (typeof q === "string" && q.trim()) incoming.push(q.trim())
      }
    }
    if (typeof params.question === "string" && params.question.trim()) {
      incoming.push(params.question.trim())
    }
    if (incoming.length === 0) return { ok: false, message: "At least one clarification question is required." }

    const lookup = { session: params.session, requestId: params.requestId, purpose: "clarification" as const }
    const found = await findTargetRecord(this.store, lookup)
    if (!found.record) return { ok: false, message: found.missing }
    const record = found.record

    // The questions land on the freshest record: the change of a parallel writer stays on it.
    let failure: string | undefined
    let merged: string[] = []
    let targetId = ""
    const requestedId = found.requestId
    const saved = await this.changeRecord(record.id, (fresh) => {
      const target = requestedId ? fresh.requests.find((r) => r.id === requestedId) : fresh.requests.find((r) => !hasAwaitingQuestions(r)) ?? fresh.requests[0]
      if (!target) {
        failure = requestedId ? `No request with id ${requestedId} in ${fresh.id}.` : `No request is on record in ${fresh.id}.`
        return false
      }
      const askedAt = new Date().toISOString()
      for (const q of incoming) recordAskedQuestion(target, q, askedAt)
      if (target.state === REQUEST_UNCONFIRMED) target.state = REQUEST_OPEN
      merged = questionsOfRequest(target)
      targetId = target.id
      return true
    })
    if (failure || !saved) {
      return { ok: false, message: failure ?? `The record ${record.id} is gone.` }
    }
    return {
      ok: true,
      message: `${merged.length} clarification question(s) recorded on ${targetId} (state=${saved.state}).`,
      record: saved,
      questions: merged,
      requestId: targetId,
    }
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
  }): Promise<{ ok: boolean; message: string; record?: MessageRecord; requestId?: string }> {
    return await recordValidationOf({
      store: this.store,
      linker: this.linker,
      changeRecord: (recordId, mutate) => this.changeRecord(recordId, mutate),
      ...params,
    })
  }

  /**
   * Record the resolution of the open questions that a reading names (D25).
   *
   * The question stays on the request - only the way out of it is written down - and a
   * request without an open question is left alone.
   */
  private async resolveQuestions(
    resolutions: Array<{ requestId: string; resolution: QuestionResolution }>,
    at: string,
  ): Promise<void> {
    for (const { requestId, resolution } of resolutions) {
      const record = await this.store.findMessageByRequestId(requestId)
      if (!record) continue
      await this.changeRecord(record.id, (fresh) => {
        const req = fresh.requests.find((r) => r.id === requestId)
        if (!req) return false
        return resolveOpenQuestions(req, resolution, at)
      })
    }
  }
}
