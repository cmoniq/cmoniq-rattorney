import type { InheritedFields, RequirementContext, RequirementRefs } from "./model.js"

/**
 * The seam between the request contract and the work engine.
 *
 * Narrow on purpose: the request contract reads tasks, renews a lease and appends ids -
 * nothing more. The work engine satisfies this interface structurally, so the two features
 * stay apart: the request contract never imports the work engine, and the two steps of the
 * chain can land in any order without a cycle between them.
 */

/** The lease of a claimed task, as far as the linking layer needs to see it. */
export interface WorkClaimView {
  sessionId: string
  leaseExpiresAt: string
  attempt: number
}

/** One verification item of a task. */
export interface WorkVerificationView {
  check: string
  status: string
}

/** The task fields the linking layer reads. */
export interface WorkTaskView {
  id: string
  title?: string
  status?: string
  project?: string
  requirements?: RequirementRefs[]
  /** The requirement context of the task - the requirements that govern it and their hashes. */
  requirementContext?: RequirementContext
  /** The requirement contexts that were replaced, oldest first. */
  requirementContextHistory?: RequirementContext[]
  claim?: WorkClaimView
  verification?: WorkVerificationView[]
  requestIds?: string[]
  commits?: string[]
}

/** The incident fields the linking layer reads. */
export interface WorkIncidentView {
  id: string
  status?: string
  requestIds?: string[]
  commits?: string[]
}

/** The task fields the linking layer writes back. */
export interface WorkTaskPatch {
  requestIds?: string[]
  commits?: string[]
  /** The requirement context of the task - it replaces the one the task held. */
  requirementContext?: RequirementContext
  /** The requirement contexts that were replaced, oldest first. */
  requirementContextHistory?: RequirementContext[]
}

/** The incident fields the linking layer writes back. */
export interface WorkIncidentPatch {
  requestIds?: string[]
  commits?: string[]
}

/** Who performs a write - the session id fences it against the claim of another session. */
export interface WorkWriteOptions {
  sessionId?: string
  attempt?: number
  force?: boolean
  now?: Date
}

/** The outcome of a work write: whether it landed and why it did not. */
export interface WorkWriteResult {
  ok: boolean
  value?: unknown
  reason?: string
}

/** Filter the request contract may pass when reading tasks through `WorkLinkPort`. */
export interface WorkLinkTaskFilter {
  readonly status?: "ongoing" | "open" | "blocked"
  readonly statuses?: readonly ("ongoing" | "open" | "blocked")[]
  readonly claimSession?: string
}

/** The work engine as far as the request contract needs it. */
export interface WorkLinkPort {
  listTasks(filter?: WorkLinkTaskFilter): Promise<WorkTaskView[]>
  getTask(id: string): Promise<WorkTaskView | undefined>
  updateTask(id: string, patch: WorkTaskPatch, opts?: WorkWriteOptions): Promise<WorkWriteResult>
  renewLease(params: {
    taskId: string
    sessionId: string
    leaseMs?: number
    now?: Date
  }): Promise<WorkWriteResult>
  getIncident(id: string): Promise<WorkIncidentView | undefined>
  updateIncident(id: string, patch: WorkIncidentPatch, opts?: WorkWriteOptions): Promise<WorkWriteResult>
}

/** The link of one request to the work items it belongs to. */
export interface WorkLink {
  taskId?: string
  incidentId?: string
  requirements?: RequirementRefs[]
  inherited?: InheritedFields
  /** The requirement context of the request - where it comes from and what it governs. */
  requirementContext?: RequirementContext
}

/** The resolved link of one request, with the task it points at. */
export interface ResolvedWorkLink {
  /** What to store on the reading. */
  link: WorkLink
  /** The linked task, when it was found. */
  task?: WorkTaskView
}

/**
 * Whether a lease is still alive.
 *
 * Mirrors the check of the work engine: a lease without a parsable expiry counts as
 * expired, so an unreadable lease never keeps a task locked forever.
 */
function hasLiveLease(claim: WorkClaimView | undefined, nowMs: number): boolean {
  if (!claim) return false
  const expiry = Date.parse(claim.leaseExpiresAt)
  if (Number.isNaN(expiry)) return false
  return expiry > nowMs
}

/**
 * A compact status line about the task of a validated request.
 *
 * The task itself stays open - closing it is an explicit act. The line only tells the agent
 * how far the task is from that decision.
 */
export function describeTaskStatus(task: WorkTaskView): string {
  const items = task.verification ?? []
  if (items.length === 0) {
    return `Task ${task.id}: no verification items yet - record them before close_task.`
  }
  const passed = items.filter((item) => item.status === "passed").length
  return `Task ${task.id}: ${passed}/${items.length} verifications passed - call close_task when ready.`
}

/**
 * Connects requests and commits to the work items they belong to.
 *
 * Every side effect is best effort: a task that does not exist, a write that is fenced or a
 * store that is unreachable must never break the request contract - the reading is recorded
 * either way.
 */
export class WorkLinker {
  constructor(private readonly port: WorkLinkPort) {}

  /** The task of a request, as far as the work engine knows it. */
  async getTask(taskId: string): Promise<WorkTaskView | undefined> {
    try {
      return await this.port.getTask(taskId)
    } catch {
      return undefined
    }
  }

  /**
   * Resolve the work item of one request.
   *
   * `taskId: null` is the explicit opt-out: a session that holds a claim may still answer an
   * off-task question. An explicit id is used as it is. Without an id the claim of the
   * session decides - but only when exactly one task is claimed, because two claims mean
   * that guessing would pick the wrong task.
   */
  async resolve(params: {
    session: string
    requestedTaskId?: string | null
    requestedIncidentId?: string
    explicitRequirements?: RequirementRefs[]
    now?: Date
  }): Promise<ResolvedWorkLink> {
    const nowMs = (params.now ?? new Date()).getTime()
    const requested = params.requestedTaskId

    let task: WorkTaskView | undefined
    let taskId: string | undefined
    let inheritedTaskId = false

    if (requested === null) {
      // The agent said: this request belongs to no task.
    } else if (typeof requested === "string" && requested.trim()) {
      taskId = requested.trim()
      task = await this.getTask(taskId)
    } else {
      const claimed = await this.claimedTasks(params.session, nowMs)
      if (claimed.length === 1) {
        task = claimed[0]
        taskId = task.id
        inheritedTaskId = true
      }
    }

    const explicit = params.explicitRequirements
    let requirements = explicit
    let inheritedRequirements = false
    if (!explicit && taskId && task?.requirements && task.requirements.length > 0) {
      requirements = structuredClone(task.requirements)
      inheritedRequirements = true
    }

    const link: WorkLink = {}
    if (taskId) link.taskId = taskId
    const incidentId = typeof params.requestedIncidentId === "string" ? params.requestedIncidentId.trim() : ""
    if (incidentId) link.incidentId = incidentId
    if (requirements && requirements.length > 0) link.requirements = structuredClone(requirements)

    const inherited: InheritedFields = {}
    if (inheritedTaskId) inherited.taskId = true
    if (inheritedRequirements) inherited.requirements = true
    if (inherited.taskId || inherited.requirements) link.inherited = inherited

    return { link, task }
  }

  /**
   * Mirror a request onto the work items it belongs to and keep the lease alive.
   *
   * The request id is appended, never the other way round: the task keeps its own history
   * and the request stays the unit of the contract.
   *
   * A requirement context of the source `search` replaces the context of the task: the task
   * governs the work from now on with the requirements the agent just read. The context that
   * was replaced stays in the history of the task (SRQ-RAT-187).
   */
  async linkRequest(params: {
    session: string
    requestId: string
    taskId?: string
    incidentId?: string
    task?: WorkTaskView
    requirementContext?: RequirementContext
  }): Promise<void> {
    if (params.taskId) {
      await this.appendTaskValue(params.taskId, "requestIds", params.requestId, params.session)
      await this.replaceTaskRequirementContext(params.taskId, params.requirementContext, params.session)
      await this.heartbeat(params.task ?? (await this.getTask(params.taskId)), params.session)
    }
    if (params.incidentId) {
      await this.appendIncidentValue(params.incidentId, "requestIds", params.requestId, params.session)
    }
  }

  /**
   * Replace the requirement context of a task with the one a request carries.
   *
   * Only a context of the source `search` replaces: an inherited context says what the task
   * already held, and writing it back would only grow the history with itself.
   */
  private async replaceTaskRequirementContext(
    taskId: string,
    context: RequirementContext | undefined,
    session: string,
  ): Promise<void> {
    if (!context || context.source !== "search") return
    try {
      const task = await this.port.getTask(taskId)
      if (!task) return
      const replaced = task.requirementContext
      const history = [...(task.requirementContextHistory ?? [])]
      if (replaced) history.push(replaced)
      await this.port.updateTask(
        taskId,
        { requirementContext: context, requirementContextHistory: history },
        { sessionId: session },
      )
    } catch {
      // A task that cannot be written keeps its context - the reading is recorded either way.
    }
  }

  /**
   * Renew the lease of a task the session holds.
   *
   * The claim of a session that keeps working would otherwise run out while the agent
   * thinks - the heartbeat is what keeps the task exclusively theirs.
   */
  async heartbeat(task: WorkTaskView | undefined, session: string): Promise<boolean> {
    if (!task?.claim || task.claim.sessionId !== session) return false
    try {
      const outcome = await this.port.renewLease({ taskId: task.id, sessionId: session })
      return outcome?.ok === true
    } catch {
      return false
    }
  }

  /**
   * Append a commit to the work items of the concluded request.
   *
   * The commit is a fact about the work, not its end: the task stays open until it is
   * closed explicitly.
   */
  async linkCommit(params: {
    session: string
    commitSha: string
    taskId?: string
    incidentId?: string
  }): Promise<void> {
    if (params.taskId) {
      await this.appendTaskValue(params.taskId, "commits", params.commitSha, params.session)
    }
    if (params.incidentId) {
      await this.appendIncidentValue(params.incidentId, "commits", params.commitSha, params.session)
    }
  }

  /** The tasks the session holds an unexpired claim on. */
  private async claimedTasks(session: string, nowMs: number): Promise<WorkTaskView[]> {
    let tasks: WorkTaskView[] = []
    try {
      tasks = await this.port.listTasks({
        claimSession: session,
        statuses: ["ongoing", "open", "blocked"],
      })
    } catch {
      return []
    }
    return tasks.filter((task) => task.claim?.sessionId === session && hasLiveLease(task.claim, nowMs))
  }

  /** Append a value to a list of a task, without repeating it. */
  private async appendTaskValue(
    taskId: string,
    field: "requestIds" | "commits",
    value: string,
    session: string,
  ): Promise<void> {
    try {
      const task = await this.port.getTask(taskId)
      if (!task) return
      const current = task[field] ?? []
      if (current.includes(value)) return
      const patch: WorkTaskPatch =
        field === "requestIds" ? { requestIds: [...current, value] } : { commits: [...current, value] }
      await this.port.updateTask(taskId, patch, { sessionId: session })
    } catch {
      // A task that cannot be written is a lost back-link, not a broken contract.
    }
  }

  /** Append a value to a list of an incident, without repeating it. */
  private async appendIncidentValue(
    incidentId: string,
    field: "requestIds" | "commits",
    value: string,
    session: string,
  ): Promise<void> {
    try {
      const incident = await this.port.getIncident(incidentId)
      if (!incident) return
      const current = incident[field] ?? []
      if (current.includes(value)) return
      const patch: WorkIncidentPatch =
        field === "requestIds" ? { requestIds: [...current, value] } : { commits: [...current, value] }
      await this.port.updateIncident(incidentId, patch, { sessionId: session })
    } catch {
      // An incident that cannot be written is a lost back-link, not a broken contract.
    }
  }
}
