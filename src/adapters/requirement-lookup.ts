import { RequestContractEngine } from "../core/engine.js"
import { WorkEngine } from "../core/work-engine.js"
import type { WorkLinkPort } from "../core/work-link.js"
import type { RequirementQuery } from "../core/model.js"
import type { RequirementLookup } from "../core/requirement-context.js"
import { readRequirementOntology, type RequirementOntology } from "../core/requirement-ontology.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { listRegisteredProjects } from "../core/requirement-search.js"
import { readRequirementTextHashesAsync } from "../core/requirement-hashes.js"
import type { Store } from "../store/types.js"
import { defaultRequirementTurnDir, requirementSearchesOfTurn } from "./requirement-turn.js"

/**
 * The requirement lookup of a checkout: the searches of the turn, the hashes of reqcoon and
 * the ontology of the workspace.
 *
 * The three answers come from three places, and all three of them can be absent: the turn
 * holds no search, reqcoon does not answer, the workspace holds no ontology. The gate reads
 * what is there and names what is missing.
 */

/** What the lookup needs to know about the checkout it reads. */
export interface RequirementLookupOptions {
  /** The root of the checkout - the workspace whose ontology and manifests are read. */
  readonly root?: string
  /** The directory of the state of the turn - the searches travel through it. */
  readonly stateDir?: string
}

/** The lookup of a checkout. */
export function createRequirementLookup(
  options: RequirementLookupOptions = {},
): RequirementLookup {
  const stateDir = options.stateDir ?? defaultRequirementTurnDir()
  return {
    async searchesOf(session: string): Promise<readonly RequirementQuery[]> {
      return requirementSearchesOfTurn(session, stateDir)
    },
    async textHashesOf(
      _session: string,
      ids: readonly string[],
    ): Promise<ReadonlyMap<string, string> | undefined> {
      return await readRequirementTextHashesAsync(options.root, ids)
    },
    async ontologyOf(_session: string): Promise<RequirementOntology> {
      return readRequirementOntology(options.root)
    },
    projectsOf(_session: string): readonly string[] {
      return options.root ? listRegisteredProjects(options.root) : []
    },
  }
}

/**
 * The engine of the request contract for a checkout that registers its requirements.
 *
 * The engine reads the requirements of the checkout through reqcoon: the projects that the
 * checkout registers and the lookup that answers with the text hash of a requirement.
 */
export function contractEngineFor(
  store: Store,
  root: string,
  work: WorkLinkPort = new WorkEngine(store),
): RequestContractEngine {
  return new RequestContractEngine(
    store,
    work,
    requirementProjectsFor(root),
    createRequirementLookup({ root }),
  )
}
