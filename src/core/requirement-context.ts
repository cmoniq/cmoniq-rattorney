import type {
  GoverningRequirement,
  RequirementContext,
  RequirementQuery,
  RequirementRefs,
} from "./model.js"
import { normalizeRequirementRefs } from "./requirement-refs.js"
import type { RequirementProjects } from "./requirement-projects.js"
import {
  conceptsOfRequirements,
  findOntologyConcept,
  EMPTY_ONTOLOGY,
  type RequirementOntology,
} from "./requirement-ontology.js"

/**
 * The requirement context of a request and of a task (SRQ-RAT-187).
 *
 * The context is the answer to the question "which requirements govern this work, and how
 * fresh is that answer". It holds the queries of the searches with their match counts, the
 * governing ids with the text hash each requirement had, the ontology concepts and the source
 * the context came from.
 */

/**
 * What the requirement gate needs from the face it runs in.
 *
 * The gate lives in the engine, the answers live outside of it: the searches of the turn are
 * written by the IDE that runs the session, reqcoon holds the hashes and the ontology of the
 * workspace. The port keeps the engine free of the environment.
 */
export interface RequirementLookup {
  /** The requirement searches of the turn that is open for the session. */
  searchesOf(session: string): Promise<readonly RequirementQuery[]>
  /** The current text hashes of the given ids; `undefined` when reqcoon did not answer. */
  textHashesOf(session: string, ids: readonly string[]): Promise<ReadonlyMap<string, string> | undefined>
  /** The ontology of the workspace of the session. */
  ontologyOf(session: string): Promise<RequirementOntology>
  /** The ids of the Reqcoon projects that the workspace of the session registers. */
  projectsOf(session: string): readonly string[]
}

/** The requirement context of the claimed task, with the freshness of its governing ids. */
export interface RequirementContextStatus {
  /** The context itself. */
  readonly context: RequirementContext
  /** The ids of the requirements whose wording changed since the context was taken. */
  readonly changed: readonly string[]
  /** Whether reqcoon answered the text hashes - without the answer the context is unchecked. */
  readonly checked: boolean
}

/** The plain ids of a set of requirement references, without their duplicates. */
export function requirementIdsOf(refs: readonly RequirementRefs[] | undefined): string[] {
  if (!refs) return []
  const ids: string[] = []
  for (const ref of refs) {
    for (const id of [...(ref.prqs ?? []), ...(ref.ucs ?? []), ...(ref.srqs ?? [])]) {
      if (!ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

/**
 * The governing requirements of a context that also carries the ids a request cites.
 *
 * The hash of the inherited context wins for the ids it holds: a context that was taken
 * before the wording of a requirement changed must stay stale, or the change would be
 * hidden by the citation of the same id.
 */
export function mergeGoverning(
  inherited: readonly GoverningRequirement[] | undefined,
  cited: readonly GoverningRequirement[],
): GoverningRequirement[] {
  const merged: GoverningRequirement[] = []
  for (const entry of inherited ?? []) {
    if (!merged.some((item) => item.id === entry.id)) merged.push({ ...entry })
  }
  for (const entry of cited) {
    if (!merged.some((item) => item.id === entry.id)) merged.push({ ...entry })
  }
  return merged
}

/**
 * The governing requirements whose wording changed since the context was taken.
 *
 * A requirement that reqcoon does not hold any more is not stale: it left the workspace,
 * and there is nothing to show again.
 */
export function changedGoverning(
  context: RequirementContext,
  hashes: ReadonlyMap<string, string>,
): GoverningRequirement[] {
  return (context.governing ?? []).filter((entry) => {
    const current = hashes.get(entry.id)
    if (current === undefined) return false
    return current !== entry.textHash
  })
}

/**
 * The concepts of a requirement context: the ones the ontology links to the governing
 * requirements and the ones the agent named.
 */
export function conceptsOfContext(
  ontology: RequirementOntology,
  governing: readonly GoverningRequirement[],
  named: readonly string[],
): string[] {
  const ids: string[] = []
  const linked = conceptsOfRequirements(
    ontology,
    governing.map((entry) => entry.id),
  )
  for (const concept of linked) {
    if (!ids.includes(concept.id)) ids.push(concept.id)
  }
  for (const name of named) {
    const concept = findOntologyConcept(ontology, name)
    if (concept && !ids.includes(concept.id)) ids.push(concept.id)
  }
  return ids
}

/** A word of the reading that a concept of the context lists as a word to avoid. */
export interface AvoidedWord {
  /** The word that must not be used. */
  word: string
  /** The label of the concept that lists the word. */
  label: string
}

/**
 * The words of a text that the concepts of a context list as words to avoid.
 *
 * The words are matched as phrases, in the writing of the reading: the concept "PR-ready
 * branch" avoids the phrase "review-ready branch", and a reading that writes it is warned
 * about - the reading itself is not refused.
 */
export function avoidedWords(
  ontology: RequirementOntology,
  concepts: readonly string[],
  text: string,
): AvoidedWord[] {
  if (!text.trim() || concepts.length === 0) return []
  const haystack = text.toLowerCase()
  const found: AvoidedWord[] = []
  for (const id of concepts) {
    const concept = findOntologyConcept(ontology, id)
    if (!concept) continue
    for (const word of concept.avoid ?? []) {
      const needle = word.trim().toLowerCase()
      if (!needle) continue
      if (!haystack.includes(needle)) continue
      if (found.some((entry) => entry.word === word && entry.label === concept.label)) continue
      found.push({ word, label: concept.label })
    }
  }
  return found
}

/** The warning of the reading that names the words to avoid. */
export function formatAvoidedWords(words: readonly AvoidedWord[]): string {
  if (words.length === 0) return ""
  const named = words
    .map((entry) => `"${entry.word}" (the ontology concept "${entry.label}")`)
    .join(", ")
  return `Warning: the reading uses ${named}, which the ontology of the workspace lists as a word to avoid.`
}

/** The requirement references of a task and the context that carries their hashes. */
export interface TaskRequirements {
  /** The references, in the shape the record holds. */
  requirements?: RequirementRefs[]
  /** The context of the task: the governing ids with the text hash each had. */
  context?: RequirementContext
}

/**
 * The requirement references of a task and the requirement context that holds their hashes.
 *
 * The ids are resolved against the projects of the workspace, and the text hashes come from
 * reqcoon - a workspace without reqcoon keeps the ids without hashes.
 */
export async function buildTaskRequirements(params: {
  ids: readonly string[] | undefined
  projects?: RequirementProjects
  lookup?: RequirementLookup
  session?: string
}): Promise<{ ok: true; value: TaskRequirements } | { ok: false; detail: string }> {
  if (!params.ids || params.ids.length === 0) return { ok: true, value: {} }
  const refs = normalizeRequirementRefs([...params.ids], params.projects)
  if (!refs.ok) {
    return {
      ok: false,
      detail: refs.violations
        .map((violation) => `${violation.field}: ${violation.value} (${violation.rule})`)
        .join("; "),
    }
  }
  const ids = requirementIdsOf(refs.requirements)
  if (ids.length === 0) return { ok: true, value: {} }
  const hashes = await params.lookup?.textHashesOf(params.session ?? "", ids)
  const governing: GoverningRequirement[] = ids.map((id) => ({
    id,
    ...(hashes?.get(id) ? { textHash: hashes.get(id) as string } : {}),
  }))
  const ontology = (await params.lookup?.ontologyOf(params.session ?? "")) ?? EMPTY_ONTOLOGY
  const concepts = conceptsOfContext(ontology, governing, [])
  return {
    ok: true,
    value: {
      ...(refs.requirements ? { requirements: refs.requirements } : {}),
      context: taskRequirementContext(governing, concepts),
    },
  }
}

/** The requirement context of a task that was taken from the ids of its requirements. */
export function taskRequirementContext(
  governing: readonly GoverningRequirement[],
  concepts: readonly string[] = [],
): RequirementContext {
  return {
    ...(governing.length > 0 ? { governing: [...governing] } : {}),
    ...(concepts.length > 0 ? { concepts: [...concepts] } : {}),
    source: "task",
  }
}

/**
 * The requirement context of a task: the context itself and the contexts it replaced.
 *
 * The task keeps the context that governs it and the contexts that were replaced, so that a task
 * whose requirements changed still shows what governed it before (SRQ-RAT-187).
 */
export interface TaskRequirementContext {
  /** The requirement context of the task - the requirements that govern it and their hashes. */
  requirementContext?: RequirementContext
  /** The requirement contexts that were replaced, oldest first. */
  requirementContextHistory?: RequirementContext[]
}

/** The fields of a new task that carry its requirement context. */
export function requirementContextFields(input: TaskRequirementContext): TaskRequirementContext {
  return {
    ...(input.requirementContext ? { requirementContext: input.requirementContext } : {}),
    ...(input.requirementContextHistory
      ? { requirementContextHistory: [...input.requirementContextHistory] }
      : {}),
  }
}

