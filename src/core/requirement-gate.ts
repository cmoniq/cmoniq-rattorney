import type { RequirementContext, RequirementQuery } from "./model.js"
import {
  avoidedWords,
  changedGoverning,
  conceptsOfContext,
  formatAvoidedWords,
  mergeGoverning,
  type RequirementLookup,
} from "./requirement-context.js"
import {
  EMPTY_ONTOLOGY,
  findOntologyConcept,
  nearestOntologyConcepts,
  type OntologyConcept,
  type RequirementOntology,
} from "./requirement-ontology.js"
import { buildRequirementSearchRefusal } from "./requirement-search.js"

/**
 * The requirement gate: what a reading needs before it is on record.
 *
 * Simon's rule of 2026-11-27 says that the agent looks at the requirements before it says what
 * it understands. The rule has two ways in (SRQ-RAT-187, SRQ-RAT-188):
 *
 * - the agent searched in this turn - the searches of the session are the record of that, and
 * - the request holds a fresh requirement context that it inherited from the task it belongs to
 *   or from the request it continues.
 *
 * The gate runs after the link is resolved: only then is known which task the request belongs
 * to, and only then can the context of the task be inherited.
 */

/** One request of a reading, as the gate sees it. */
export interface GateRequest {
  /** The number of the request in the reading, starting at one. */
  index: number
  /** The title of the request - it names the request in a refusal. */
  title?: string
  /** The ids of the requirements that the request cites. */
  cited: string[]
  /** The ids of the ontology concepts that the agent named. */
  named: string[]
  /** The requirement context of the task the request is linked to. */
  taskContext?: RequirementContext
  /** The requirement context of the request that this request continues. */
  continuedContext?: RequirementContext
  /** The text of the request - the words to avoid are looked for in it. */
  text: string
}

/** The verdict of the requirement gate. */
export interface GateVerdict {
  /** Whether the reading may be recorded. */
  ok: boolean
  /** The refusal of a reading that the gate does not let through. */
  message?: string
  /** The requirement context of every request, in the order of the requests. */
  contexts: Array<RequirementContext | undefined>
  /** The warnings about the words that the ontology asks to avoid. */
  warnings: string[]
  /** The numbers of the requests whose context could not be checked. */
  unchecked: number[]
}

export class RequirementGate {
  constructor(private readonly lookup: RequirementLookup) {}

  /**
   * The verdict of the gate for one reading.
   *
   * The gate reads the searches of the turn, the hashes of reqcoon and the ontology of the
   * workspace, and answers with the contexts of the requests: what governs them and how fresh
   * that answer is.
   */
  async check(params: {
    session: string
    requests: readonly GateRequest[]
  }): Promise<GateVerdict> {
    const projects = this.lookup.projectsOf(params.session)
    // A workspace that registers no project has no requirements to look at.
    if (projects.length === 0) return { ok: true, contexts: [], warnings: [], unchecked: [] }
    const searches = (await this.lookup.searchesOf(params.session)) ?? []
    const ontology = (await this.lookup.ontologyOf(params.session)) ?? EMPTY_ONTOLOGY
    const ids = idsOfRequests(params.requests)
    const hashes = ids.length > 0 ? await this.lookup.textHashesOf(params.session, ids) : undefined

    const unknown = this.unknownConcept(params.requests, ontology)
    if (unknown) {
      return { ok: false, message: unknown, contexts: [], warnings: [], unchecked: [] }
    }

    const contexts = params.requests.map((request) =>
      this.contextOf(request, searches, hashes, ontology),
    )
    const warnings = params.requests.flatMap((request, index) => {
      const context = contexts[index]
      if (!context) return []
      const words = avoidedWords(ontology, context.concepts ?? [], request.text)
      return words.length > 0 ? [formatAvoidedWords(words)] : []
    })

    // A search of this session in this turn is the proof that the agent looked at the
    // requirements; nothing else has to be checked.
    if (searches.length > 0) {
      return { ok: true, contexts, warnings, unchecked: [] }
    }

    const stale: Array<{ index: number; changed: ReturnType<typeof changedGoverning> }> = []
    const unchecked: number[] = []
    for (const [position, request] of params.requests.entries()) {
      const context = contexts[position]
      if (!context || (context.source !== "task" && context.source !== "continued")) {
        return {
          ok: false,
          message: buildRequirementSearchRefusal(projects),
          contexts,
          warnings,
          unchecked,
        }
      }
      const governing = context.governing ?? []
      if (governing.length === 0) continue
      // Reqcoon did not answer: the context cannot be checked, and a context that cannot be
      // checked is accepted - the log says which requests were unchecked.
      if (!hashes) {
        unchecked.push(request.index)
        continue
      }
      const changed = changedGoverning(context, hashes)
      if (changed.length > 0) stale.push({ index: request.index, changed })
    }

    if (stale.length > 0) {
      return { ok: false, message: buildStaleRefusal(stale), contexts, warnings, unchecked }
    }
    return { ok: true, contexts, warnings, unchecked }
  }

  /**
   * The requirement context of one request.
   *
   * The searches of the turn win when the request cites requirements: the agent read them
   * just now. Else the context of the task is inherited, and else the context of the request
   * that this request continues.
   */
  private contextOf(
    request: GateRequest,
    searches: readonly RequirementQuery[],
    hashes: ReadonlyMap<string, string> | undefined,
    ontology: RequirementOntology,
  ): RequirementContext | undefined {
    const cited: RequirementContext["governing"] = request.cited.map((id) => ({
      id,
      ...(hashes?.get(id) ? { textHash: hashes.get(id) as string } : {}),
    }))

    if (request.cited.length > 0 && searches.length > 0) {
      const concepts = conceptsOfContext(ontology, cited, request.named)
      return {
        source: "search",
        queries: searches.map((query) => ({ ...query })),
        ...(cited.length > 0 ? { governing: cited } : {}),
        ...(concepts.length > 0 ? { concepts } : {}),
      }
    }

    const inherited = request.taskContext ?? request.continuedContext
    if (!inherited) return undefined
    const source = request.taskContext ? "task" : "continued"
    const governing = mergeGoverning(inherited.governing, cited)
    // The concepts the inherited context holds stay: they were resolved when it was taken.
    const concepts = [
      ...(inherited.concepts ?? []),
      ...conceptsOfContext(ontology, governing, request.named),
    ].filter((id, index, all) => all.indexOf(id) === index)
    return {
      ...(inherited.queries ? { queries: inherited.queries.map((query) => ({ ...query })) } : {}),
      ...(governing.length > 0 ? { governing } : {}),
      ...(concepts.length > 0 ? { concepts } : {}),
      source,
    }
  }

  /** The refusal of a request that names an ontology concept the workspace does not hold. */
  private unknownConcept(
    requests: readonly GateRequest[],
    ontology: RequirementOntology,
  ): string | undefined {
    for (const request of requests) {
      for (const name of request.named) {
        if (findOntologyConcept(ontology, name)) continue
        return buildUnknownConceptRefusal(request, name, nearestOntologyConcepts(ontology, name))
      }
    }
    return undefined
  }
}

/** The ids of the requirements that the requests of a reading mention. */
function idsOfRequests(requests: readonly GateRequest[]): string[] {
  const ids: string[] = []
  for (const request of requests) {
    for (const id of request.cited) if (!ids.includes(id)) ids.push(id)
    for (const entry of request.taskContext?.governing ?? []) {
      if (!ids.includes(entry.id)) ids.push(entry.id)
    }
    for (const entry of request.continuedContext?.governing ?? []) {
      if (!ids.includes(entry.id)) ids.push(entry.id)
    }
  }
  return ids
}

/** The refusal of a reading whose requirement context is stale. */
function buildStaleRefusal(
  stale: ReadonlyArray<{ index: number; changed: ReadonlyArray<{ id: string; textHash?: string }> }>,
): string {
  const lines: string[] = [
    "The reading is not on record: the requirement context of the reading is stale - the wording of a governing requirement changed since the context was taken.",
    "",
  ]
  for (const entry of stale) {
    lines.push(`Request #${entry.index}:`)
    for (const changed of entry.changed) {
      lines.push(`  ${changed.id} (text hash ${changed.textHash ?? "unknown"})`)
    }
  }
  lines.push("")
  lines.push("Do this first:")
  const ids = [...new Set(stale.flatMap((entry) => entry.changed.map((changed) => changed.id)))]
  lines.push(`1. Show the changed requirements again: ${ids.map((id) => `reqcoon show ${id}`).join(", ")}.`)
  lines.push("2. Search again and record the reading with the requirements that govern it.")
  return lines.join("\n")
}

/** The refusal of a reading that names an ontology concept the workspace does not hold. */
function buildUnknownConceptRefusal(
  request: GateRequest,
  name: string,
  nearest: readonly OntologyConcept[],
): string {
  const lines: string[] = [
    `The reading is not on record: request #${request.index} names the ontology concept "${name}", which the ontology of this workspace does not hold.`,
    "",
  ]
  if (nearest.length > 0) {
    lines.push("The nearest concepts:")
    for (const concept of nearest) lines.push(`  ${concept.id} (${concept.label})`)
    lines.push("")
  }
  lines.push("Do this first:")
  lines.push(`1. Name the concept the way the ontology holds it: ${nearest.map((concept) => `"${concept.id}"`).join(", ")}.`)
  lines.push("2. Record the reading again with the concept that governs the work.")
  return lines.join("\n")
}
