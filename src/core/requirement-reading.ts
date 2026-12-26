import type { GoverningRequirement, MessageRecord, RequirementContext, RequirementQuery } from "./model.js"
import type { ReadingRequestInput } from "./engine-inputs.js"
import { RequirementGate, type GateRequest, type GateVerdict } from "./requirement-gate.js"
import type { RequirementLookup } from "./requirement-context.js"
import type { WorkLinkPort, WorkTaskView } from "./work-link.js"
import type { Store } from "../store/types.js"

/**
 * The requirement context of the requests of a reading.
 *
 * The reading is what the agent hands over; the requirement context says which requirements
 * govern each of its requests and whether the reading may be recorded at all.
 */

/** The ids of the ontology concepts that a request names. */
export function conceptIdsOf(concepts: string[] | undefined): string[] {
  if (!concepts) return []
  return concepts.filter(
    (concept): concept is string => typeof concept === "string" && concept.trim() !== "",
  )
}

/**
 * The text of a request - the words that the ontology asks to avoid are looked for in it.
 *
 * The facts of the message belong to the reading as well: a word that the ontology forbids
 * stays forbidden in the facts of the message.
 */
export function readingTextOf(request: ReadingRequestInput, facts: string | undefined): string {
  return [
    request.title,
    request["requested-action"],
    request["expected-result"],
    request["higher-goal"],
    facts,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .join("\n")
}

/**
 * The requirement context of the request that another request continues.
 *
 * The context of the continued request is the context of the work that goes on - the source
 * of the inherited context says so.
 */
export async function continuedContextOf(
  store: Store,
  requestId: string | undefined,
): Promise<RequirementContext | undefined> {
  const id = requestId?.trim()
  if (!id) return undefined
  const record = await store.findMessageByRequestId(id)
  const continued = record?.requests.find((entry) => entry.id === id)
  return continued?.reading?.requirementContext
}

/**
 * The verdict of the requirement gate for the requests of a reading.
 *
 * A workspace that cannot answer the questions of the gate - no lookup, no registered
 * project - has no gate: the reading is recorded as it is.
 */
export async function checkRequirementContexts(params: {
  session: string
  requests: readonly GateRequest[]
  lookup?: RequirementLookup
}): Promise<GateVerdict> {
  if (!params.lookup) return { ok: true, contexts: [], warnings: [], unchecked: [] }
  return await new RequirementGate(params.lookup).check({
    session: params.session,
    requests: params.requests,
  })
}

/**
 * Merge a post-reading requirement lookup into an existing (or absent) requirement context.
 *
 * Appends/updates the lookup query (merging project scopes cleanly) and refreshes the stored
 * text hash of any governing requirement explicitly inspected via `reqcoon show` (SRQ-RAT-187).
 */
export function mergePostReadingLookup(
  existing: RequirementContext | undefined,
  lookup: RequirementQuery,
  refreshedHashes?: ReadonlyMap<string, string>,
): RequirementContext {
  const prevQueries = existing?.queries ?? []
  const idx = prevQueries.findIndex((entry) => entry.query === lookup.query)
  const nextQuery: RequirementQuery = {
    query: lookup.query,
    matches: lookup.matches,
    ...(lookup.projects && lookup.projects.length > 0 ? { projects: [...lookup.projects] } : {}),
  }
  const queries =
    idx >= 0
      ? prevQueries.map((entry, i) => (i === idx ? mergeQuery(entry, nextQuery) : { ...entry }))
      : [...prevQueries.map((entry) => ({ ...entry })), nextQuery]

  let governing: GoverningRequirement[] | undefined = existing?.governing?.map((entry) => {
    const freshHash = refreshedHashes?.get(entry.id)
    return freshHash ? { ...entry, textHash: freshHash } : { ...entry }
  })
  if (governing && governing.length === 0) governing = undefined

  return {
    source: existing?.source ?? "search",
    queries,
    ...(governing ? { governing } : {}),
    ...(existing?.concepts && existing.concepts.length > 0 ? { concepts: [...existing.concepts] } : {}),
  }
}

function mergeQuery(previous: RequirementQuery, incoming: RequirementQuery): RequirementQuery {
  const projects =
    previous.projects && incoming.projects
      ? [...new Set([...previous.projects, ...incoming.projects])].sort()
      : undefined
  return {
    query: incoming.query,
    matches: incoming.matches,
    ...(projects && projects.length > 0 ? { projects } : {}),
  }
}

/**
 * Renew the hash of the shown requirements in every request of the session, finished ones too.
 *
 * The write gate compares the requirements of a finished request again when a file of that
 * request is edited later. Without the renewal, no lookup could ever lift that refusal
 * (SRQ-RAT-188). Only the hash changes: a finished request gets no new lookup and no new state.
 */
async function renewShownHashes(
  records: readonly MessageRecord[],
  shownHashes: ReadonlyMap<string, string>,
  changeRecord: (recordId: string, mutate: (record: MessageRecord) => boolean) => Promise<MessageRecord | undefined>,
): Promise<void> {
  const renew = (record: MessageRecord): boolean => {
    let changed = false
    for (const { reading } of record.requests) {
      for (const entry of reading?.requirementContext?.governing ?? []) {
        const hash = shownHashes.get(entry.id)
        if (!hash || hash === entry.textHash) continue
        entry.textHash = hash
        changed = true
      }
    }
    return changed
  }
  for (const record of records) {
    // The check runs on a copy, so that only a record with an outdated hash is written.
    if (renew(structuredClone(record))) await changeRecord(record.id, renew)
  }
}

/**
 * Record a post-reading requirement lookup onto active open requests of the governing message
 * and onto any linked or claimed task, and renew the hashes of the shown requirements in every
 * request of the session (SRQ-RAT-187).
 */
export async function applyPostReadingLookup(params: {
  session: string
  lookup: RequirementQuery
  shownIds?: readonly string[]
  record?: MessageRecord
  /** Every message of the session, with its finished requests. */
  sessionRecords?: readonly MessageRecord[]
  claimed?: WorkTaskView
  work?: WorkLinkPort
  textHashesOf?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string> | undefined>
  changeRecord: (recordId: string, mutate: (record: MessageRecord) => boolean) => Promise<MessageRecord | undefined>
}): Promise<boolean> {
  const shownIds = params.shownIds?.length ? [...new Set(params.shownIds)] : []
  const refreshedHashes = shownIds.length > 0 && params.textHashesOf ? await params.textHashesOf(shownIds) : undefined
  if (refreshedHashes) await renewShownHashes(params.sessionRecords ?? [], refreshedHashes, params.changeRecord)

  const open = params.record?.requests.filter((req) => !req.decision && !req.validation) ?? []
  if (open.length === 0 && !params.claimed) return false

  const taskIds = new Set<string>()
  if (params.claimed) taskIds.add(params.claimed.id)
  if (params.record && open.length > 0) {
    await params.changeRecord(params.record.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (req.decision || req.validation || !req.reading) continue
        req.reading.requirementContext = mergePostReadingLookup(
          req.reading.requirementContext,
          params.lookup,
          refreshedHashes,
        )
        if (req.reading.taskId) taskIds.add(req.reading.taskId)
        changed = true
      }
      return changed
    })
  }

  if (params.work) {
    for (const taskId of taskIds) {
      try {
        const task = await params.work.getTask(taskId)
        if (!task) continue
        const next = mergePostReadingLookup(task.requirementContext, params.lookup, refreshedHashes)
        await params.work.updateTask(taskId, { requirementContext: next }, { sessionId: params.session })
      } catch {
        // Best-effort task mirror; the lookup still lives on the open request and turn state.
      }
    }
  }
  return true
}
