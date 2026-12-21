import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The ontology of a workspace: the concepts that the requirements share.
 *
 * The ontology lives in `.reqcoon/ontology.json` next to the manifests of the projects:
 * reqcoon reads it, and so does the attorney - a concept that reqcoon links to a governing
 * requirement belongs to the requirement context of the request, and a word that a concept
 * lists as a word to avoid is a warning in the answer of the reading.
 */

/** The file of the ontology, relative to the root of the workspace. */
export const ONTOLOGY_FILE = join(".reqcoon", "ontology.json")

/** One concept of the ontology. */
export interface OntologyConcept {
  /** The id of the concept, e.g. "landing". */
  id: string
  /** The name a reader sees, e.g. "Branch landing". */
  label: string
  /** What the concept means. */
  definition?: string
  /** The other names the concept answers to. */
  aliases?: readonly string[]
  /** The concept this one is a specialisation of. */
  broader?: string
  /** The requirements the concept belongs to. */
  srqs?: readonly string[]
  /** The words that must not be used for the concept. */
  avoid?: readonly string[]
}

/** The ontology of a workspace. */
export interface RequirementOntology {
  /** Every concept of the ontology. */
  readonly concepts: readonly OntologyConcept[]
}

/** The ontology of a workspace that holds no ontology: no concept, no word to avoid. */
export const EMPTY_ONTOLOGY: RequirementOntology = { concepts: [] }

/**
 * Read the ontology of a workspace.
 *
 * A workspace without an ontology file has no concepts; a file that cannot be read has none
 * either - the reading is not refused because a concept file is broken, it only loses the
 * concepts and the warnings they carry.
 */
export function readRequirementOntology(root: string | undefined): RequirementOntology {
  if (!root) return EMPTY_ONTOLOGY
  const path = join(root, ONTOLOGY_FILE)
  if (!existsSync(path)) return EMPTY_ONTOLOGY
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { concepts?: unknown }
    const raw = Array.isArray(parsed.concepts) ? parsed.concepts : []
    const concepts: OntologyConcept[] = []
    for (const entry of raw) {
      const concept = readConcept(entry)
      if (concept) concepts.push(concept)
    }
    return { concepts }
  } catch {
    return EMPTY_ONTOLOGY
  }
}

/** One concept of the ontology file, when the file holds one. */
function readConcept(raw: unknown): OntologyConcept | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const entry = raw as Record<string, unknown>
  const id = typeof entry.id === "string" ? entry.id.trim() : ""
  if (!id) return undefined
  const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id
  return {
    id,
    label,
    ...(typeof entry.definition === "string" ? { definition: entry.definition } : {}),
    ...(Array.isArray(entry.aliases) ? { aliases: stringsOf(entry.aliases) } : {}),
    ...(typeof entry.broader === "string" ? { broader: entry.broader } : {}),
    ...(Array.isArray(entry.srqs) ? { srqs: stringsOf(entry.srqs) } : {}),
    ...(Array.isArray(entry.avoid) ? { avoid: stringsOf(entry.avoid) } : {}),
  }
}

function stringsOf(raw: readonly unknown[]): string[] {
  return raw.filter((value): value is string => typeof value === "string" && value.trim() !== "")
}

/**
 * The concept of the ontology that answers to a name.
 *
 * A name is the id of a concept, its label or one of its aliases - the three ways the
 * agent can name a concept.
 */
export function findOntologyConcept(
  ontology: RequirementOntology,
  name: string,
): OntologyConcept | undefined {
  const wanted = name.trim().toLowerCase()
  if (!wanted) return undefined
  return ontology.concepts.find((concept) => {
    if (concept.id.toLowerCase() === wanted) return true
    if (concept.label.toLowerCase() === wanted) return true
    return (concept.aliases ?? []).some((alias) => alias.trim().toLowerCase() === wanted)
  })
}

/**
 * The concepts of the ontology that are the nearest to a name.
 *
 * The refusal of an unknown concept has to name the way out, so it names the concepts whose
 * id, label or alias holds the most of the letters of the name that was given.
 */
export function nearestOntologyConcepts(
  ontology: RequirementOntology,
  name: string,
  limit = 3,
): OntologyConcept[] {
  const wanted = name.trim().toLowerCase()
  if (!wanted) return []
  const scored = ontology.concepts
    .map((concept) => ({ concept, score: similarityOf(wanted, concept) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.concept.id.localeCompare(b.concept.id))
  return scored.slice(0, limit).map((entry) => entry.concept)
}

/** How much of the name the concept holds - the length of the longest common part. */
function similarityOf(wanted: string, concept: OntologyConcept): number {
  const names = [concept.id, concept.label, ...(concept.aliases ?? [])]
  let best = 0
  for (const name of names) {
    const candidate = name.trim().toLowerCase()
    if (!candidate) continue
    if (candidate.includes(wanted) || wanted.includes(candidate)) {
      best = Math.max(best, Math.min(candidate.length, wanted.length))
      continue
    }
    best = Math.max(best, commonPartLength(candidate, wanted))
  }
  return best
}

/** The length of the longest run of letters that two names share. */
function commonPartLength(left: string, right: string): number {
  let best = 0
  for (let start = 0; start < left.length; start++) {
    for (let end = start + 1; end <= left.length; end++) {
      const part = left.slice(start, end)
      if (right.includes(part) && part.length > best) best = part.length
    }
  }
  return best
}

/**
 * The concepts that the ontology links to the given requirements.
 *
 * The link runs the other way round: a concept names the requirements it belongs to, and
 * the requirement context of a request holds the concepts of its governing requirements.
 */
export function conceptsOfRequirements(
  ontology: RequirementOntology,
  ids: readonly string[],
): OntologyConcept[] {
  if (ids.length === 0) return []
  const wanted = new Set(ids)
  return ontology.concepts.filter((concept) =>
    (concept.srqs ?? []).some((id) => wanted.has(id)),
  )
}
