import type {
  RequirementLookup,
  RequirementOntology,
  RequirementQuery,
  WorkIncidentView,
  WorkLinkPort,
  WorkTaskPatch,
  WorkTaskView,
  WorkWriteOptions,
  WorkWriteResult,
} from "../src/index.js"

/**
 * The answers of the workspace about the requirements, in a test.
 *
 * The lookup is the port the requirement gate reads: the searches of the turn, the text hashes
 * of reqcoon, the ontology of the workspace and the projects it registers. A test tells the
 * lookup what the workspace answers - and what it does not answer.
 */
export class FakeRequirementLookup implements RequirementLookup {
  /** The searches of the turn, per session. */
  readonly searches = new Map<string, RequirementQuery[]>()
  /** The current text hash of every requirement reqcoon holds. */
  readonly hashes = new Map<string, string>()
  /** The ontology of the workspace. */
  ontology: RequirementOntology = { concepts: [] }
  /** The projects the workspace registers. */
  projects: readonly string[] = ["rattorney"]
  /** Reqcoon does not answer the hashes - the gate cannot check a context then. */
  silent = false

  /** The session saw a search for the query. */
  search(session: string, query: string, matches: number): this {
    this.searches.set(session, [...(this.searches.get(session) ?? []), { query, matches }])
    return this
  }

  /** Reqcoon holds the requirement with that text hash. */
  hash(id: string, textHash: string): this {
    this.hashes.set(id, textHash)
    return this
  }

  async searchesOf(session: string): Promise<readonly RequirementQuery[]> {
    return this.searches.get(session) ?? []
  }

  async textHashesOf(
    _session: string,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string> | undefined> {
    if (this.silent) return undefined
    const answer = new Map<string, string>()
    for (const id of ids) {
      const hash = this.hashes.get(id)
      if (hash) answer.set(id, hash)
    }
    return answer
  }

  async ontologyOf(_session: string): Promise<RequirementOntology> {
    return this.ontology
  }

  projectsOf(_session: string): readonly string[] {
    return this.projects
  }
}

/**
 * The work items of a test, in memory.
 *
 * The tasks keep the patches that are written to them, so a test can read what the linking
 * layer wrote.
 */
export class FakeWorkEngine implements WorkLinkPort {
  readonly tasks = new Map<string, WorkTaskView>()
  readonly incidents = new Map<string, WorkIncidentView>()

  async listTasks(): Promise<WorkTaskView[]> {
    return [...this.tasks.values()]
  }

  async getTask(id: string): Promise<WorkTaskView | undefined> {
    return this.tasks.get(id)
  }

  async updateTask(
    id: string,
    patch: WorkTaskPatch,
    _opts?: WorkWriteOptions,
  ): Promise<WorkWriteResult> {
    const task = this.tasks.get(id)
    if (!task) return { ok: false, reason: "not-found" }
    const next: WorkTaskView = { ...task, ...patch }
    this.tasks.set(id, next)
    return { ok: true, value: next }
  }

  async renewLease(_params: {
    taskId: string
    sessionId: string
    leaseMs?: number
    now?: Date
  }): Promise<WorkWriteResult> {
    const task = this.tasks.get(_params.taskId)
    if (!task) return { ok: false, reason: "not-found" }
    return { ok: true, value: task }
  }

  async getIncident(id: string): Promise<WorkIncidentView | undefined> {
    return this.incidents.get(id)
  }

  async updateIncident(
    id: string,
    patch: { requestIds?: string[]; commits?: string[] },
    _opts?: WorkWriteOptions,
  ): Promise<WorkWriteResult> {
    const incident = this.incidents.get(id)
    if (!incident) return { ok: false, reason: "not-found" }
    const next: WorkIncidentView = { ...incident, ...patch }
    this.incidents.set(id, next)
    return { ok: true, value: next }
  }
}

/** A task the session holds the claim on. */
export function claimedTask(
  id: string,
  session: string,
  context?: WorkTaskView["requirementContext"],
): WorkTaskView {
  return {
    id,
    title: `Task ${id}`,
    status: "ongoing",
    project: "rattorney",
    claim: {
      sessionId: session,
      attempt: 1,
      leaseExpiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    },
    ...(context ? { requirementContext: context } : {}),
  }
}
