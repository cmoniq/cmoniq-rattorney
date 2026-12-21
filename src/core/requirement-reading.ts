import type { RequirementContext } from "./model.js"
import type { ReadingRequestInput } from "./engine-inputs.js"
import { RequirementGate, type GateRequest, type GateVerdict } from "./requirement-gate.js"
import type { RequirementLookup } from "./requirement-context.js"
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
