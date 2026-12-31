import type { MessageRecord } from "../core/model.js"
import type { MessageState } from "../core/states.js"
import { WORK_SCHEMA_VERSION, type Incident, type IncidentStatus, type Task, type TaskStatus } from "../core/work-model.js"
import { MEMORY_SCHEMA_VERSION, type Memory, type MemoryFilter } from "../core/memory-model.js"

/**
 * Who the approval came from.
 *
 * `agent` - the agent's own validation of a request is the approval (the request carries
 * the tree and the paths). `owner` - the owner committed at the keyboard; the owner is
 * the reviewer of his own commit.
 */
export type ApprovalSource = "agent" | "owner"

/** Approval token stored for one repository until `pre-commit` consumes it into `pending`. */
export interface ApprovalToken {
  id: string
  schemaVersion: number
  type: "approval-token"
  /** Canonical repository root path. */
  repo: string
  /** Git tree hash the approval covers. */
  tree: string
  /** Approved repo-relative paths (empty when approving whole index). */
  paths: string[]
  /** Optional request id and session id linking P1 commit approval to P3 request contract. */
  requestId?: string
  sessionId?: string
  /** Who approved - the agent's validation or the owner at the keyboard. */
  source?: ApprovalSource
  /** Whether pre-commit has consumed this token and handed it to post-commit. */
  pending?: boolean
  createdAt: string
}

/** Append-only ledger entry recording an approved commit SHA for `pre-push`. */
export interface CommitLedgerEntry {
  id: string
  schemaVersion: number
  type: "commit-ledger"
  repo: string
  sha: string
  /** The tree of the commit - the ledger is content-addressed, so a rewritten SHA still matches. */
  tree: string
  requestId?: string
  sessionId?: string
  source?: ApprovalSource
  approvedAt: string
}

/** Structured context describing why a store call could not reach the backing service. */
export interface StoreUnavailableContext {
  /** The store operation that failed (e.g. `listAllMessages`, `health`). */
  readonly operation?: string
  /** Concise reason for the failure (e.g. `timeout after 5000 ms`, `HTTP 503: ...`). */
  readonly reason?: string
}

/** Raised when the backing store cannot be reached (used to enforce D14 fail-closed vs fail-open). */
export class StoreUnavailableError extends Error {
  readonly operation: string | undefined
  readonly reason: string | undefined

  constructor(message: string, public readonly cause?: unknown, context?: StoreUnavailableContext) {
    super(message)
    this.name = "StoreUnavailableError"
    this.operation = context?.operation
    this.reason = context?.reason
  }
}

/**
 * Raised when the store refuses the credentials of the caller.
 *
 * The remote service rejected the bearer token: the request never reached the documents, so
 * this is not an outage - the configuration is wrong. The commit gate treats it like an
 * outage anyway, because a gate that cannot ask its question cannot approve a commit.
 */
export class StoreAuthError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message)
    this.name = "StoreAuthError"
  }
}

/** Raised when a document carries a schemaVersion newer than this package supports. */
export class SchemaVersionError extends Error {
  constructor(
    public readonly foundVersion: number,
    public readonly supportedVersion: number,
    public readonly documentId: string,
  ) {
    super(
      `Document ${documentId} has schemaVersion ${foundVersion}, newer than supported version ${supportedVersion}. Upgrade request-contract-attorney before writing.`,
    )
    this.name = "SchemaVersionError"
  }
}

export interface StoreHealth {
  ok: boolean
  backend: string
  endpoint?: string
  detail?: string
  /** Local SQLite leg status when running in split workstation mode. */
  local?: {
    ok: boolean
    backend: string
    endpoint?: string
  }
  /**
   * The state of the offline cache - present only when the store keeps one.
   *
   * The field names the degradation instead of hiding it: a session that works from the
   * cache has to be able to say so, with the age of what it reads and the number of the
   * writes that wait for the board.
   */
  offline?: {
    /** The cache is part of this store. */
    enabled: boolean
    /** The board is unreachable and the cache answers. */
    degraded: boolean
    /** Where the cache lives. */
    cacheDir: string
    /** The age of the snapshot in seconds. */
    snapshotAgeSeconds?: number
    /** The queued writes that are not on the board yet. */
    pendingWrites: number
    /** The parked conflicts that wait for a decision. */
    parkedConflicts: number
  }
}

/** Filter of a message listing. */
export interface MessageFilter {
  state?: MessageState
  repo?: string
  repoCommon?: string
  /** Match only messages holding at least one open or unconfirmed request. */
  openOnly?: boolean
}

/** Filter of a task listing. */
export interface TaskFilter {
  project?: string
  chain?: string
  /** Exclude tasks belonging to any of the named chains (e.g. `["audit-plans"]`). */
  excludeChains?: readonly string[]
  status?: TaskStatus
  /** Match any of the named statuses; an empty list matches nothing. */
  statuses?: readonly TaskStatus[]
  /** Match only tasks carrying every named tag (AND semantics). */
  tags?: readonly string[]
  /** Match only the tasks with one of these IDs; an empty list matches nothing. */
  ids?: readonly string[]
  /** Match only tasks whose claim names this session id. */
  claimSession?: string
  /** Match only tasks that currently carry a claim record (`claim.sessionId` non-empty). */
  claimedOnly?: boolean
}

/** Filter of an incident listing. */
export interface IncidentFilter {
  project?: string
  status?: IncidentStatus
  /** Match only incidents carrying every named tag (AND semantics). */
  tags?: readonly string[]
}

/**
 * A stored document together with the revision that guards the next write.
 *
 * The revision is the CouchDB `_rev`; it is carried beside the document instead of inside it
 * so the logical object keeps the shape its schema defines.
 */
export interface StoredDoc<T> {
  /** The logical document (a task or an incident). */
  value: T
  /** Storage revision; undefined when the document does not exist. */
  rev?: string
}

/** The work databases a change feed can be asked for - the shared databases of the board. */
export type ChangeDb = "tasks" | "incidents" | "memories"

/**
 * One change of the feed: a document that changed, or the tombstone of a deleted one.
 *
 * The revision travels with the change: the next guarded write rests on it, and a feed that
 * did not carry it would cost one round trip per document.
 */
export interface ChangeEntry<T = unknown> {
  /** The id of the document. */
  id: string
  /** The sequence of the change - the position the next pull continues from. */
  seq: string
  /** The revision of the document after the change. */
  rev?: string
  /** The board deleted the document - the entry is a tombstone. */
  deleted: boolean
  /** The document after the change - absent for a tombstone. */
  doc?: T
}

/**
 * The answer of a change feed: the changes since a cursor, and the cursor of the next pull.
 *
 * The cursor is the position of the feed: the caller stores it and names it in the next
 * call, and the board answers with the changes that happened since.
 */
export interface ChangeFeed<T = unknown> {
  /** The cursor the next pull starts from. */
  cursor: string
  /** The changes since the cursor the caller named. */
  results: ChangeEntry<T>[]
}

/**
 * Raised when a guarded write cannot land because the stored document changed under the
 * caller - the store raised this instead of writing over the other writer's change.
 */
export class ConflictError extends Error {
  constructor(
    public readonly documentId: string,
    message?: string,
  ) {
    super(message ?? `Document ${documentId} changed before the write landed.`)
    this.name = "ConflictError"
  }
}

/**
 * Raised when the store service does not know the operation the caller asked for.
 *
 * The service and the client are released apart: a client that speaks a newer protocol meets
 * a service that is still on the older one. The client then falls back to the operation the
 * older service knows, instead of failing the call as an outage.
 */
export class UnknownOpError extends Error {
  constructor(public readonly op: string, message?: string) {
    super(message ?? `The store service does not know the operation ${op}.`)
    this.name = "UnknownOpError"
  }
}

/** Refuse a task or incident whose schema version is newer than this package supports. */
export function assertWorkSchema(doc: { schemaVersion?: number; id?: string }, fallbackId: string): void {
  if (typeof doc.schemaVersion === "number" && doc.schemaVersion > WORK_SCHEMA_VERSION) {
    throw new SchemaVersionError(doc.schemaVersion, WORK_SCHEMA_VERSION, doc.id ?? fallbackId)
  }
}

/** Refuse a memory whose schema version is newer than this package supports. */
export function assertMemorySchema(doc: { schemaVersion?: number; id?: string }, fallbackId: string): void {
  if (typeof doc.schemaVersion === "number" && doc.schemaVersion > MEMORY_SCHEMA_VERSION) {
    throw new SchemaVersionError(doc.schemaVersion, MEMORY_SCHEMA_VERSION, doc.id ?? fallbackId)
  }
}

/**
 * Storage seam for request-contract-attorney (D9, D10, D12).
 *
 * CouchDBStore implements this over HTTP+JSON (local or remote URL); MemoryStore implements
 * it in-process for deterministic unit tests.
 */
export interface Store {
  /**
   * The address of the backing store, when it has one.
   *
   * The commit gate names it when it refuses a commit: "the store is unreachable" without the
   * address leaves the reader without the one thing that decides what to do next. It is never
   * a credential.
   */
  readonly endpoint?: string
  /**
   * True while an offline-capable store (`CachedRemoteStore` / `SplitStore`) is serving from its
   * local cache instead of the remote board. Always `false` or `undefined` for direct stores.
   */
  readonly degraded?: boolean
  /** Ensure databases and indexes exist (idempotent). */
  init(): Promise<void>
  /** Check connectivity and store readiness. */
  health(): Promise<StoreHealth>

  // --- Request contract records ---
  /** Unguarded write of a message record (an upsert). Prefer `putMessageIfMatch` for concurrent work. */
  putMessage(record: MessageRecord): Promise<MessageRecord>
  /**
   * Read a message record with the revision that guards the next write.
   *
   * The revision is what makes a concurrent write safe: two writers that read the same
   * record cannot both land - the second one gets a `ConflictError` and reads again.
   */
  getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined>
  /**
   * Guarded write of a message record: it lands only when the stored revision still equals
   * `expectedRev` (undefined = the record must not exist yet).
   *
   * This is the atomicity the record of a session rests on: the merge of a written path
   * never overwrites the merge of a parallel writer.
   */
  putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void>
  listMessagesBySession(sessionId: string): Promise<MessageRecord[]>
  listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]>
  findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined>

  // --- Commit approval tokens & ledger (P1 + P3 fusion) ---
  putApprovalToken(token: ApprovalToken): Promise<void>
  getApprovalToken(repo: string, pending?: boolean): Promise<ApprovalToken | undefined>
  deleteApprovalToken(repo: string, pending?: boolean): Promise<void>
  recordApprovedCommit(entry: CommitLedgerEntry): Promise<void>
  isCommitApproved(repo: string, sha: string): Promise<boolean>
  /**
   * Whether the ledger holds the tree - the content - of an approved commit.
   *
   * A rebase or a squash rewrites the SHA of a commit and keeps its content, so the
   * content is what the ledger answers for.
   */
  isTreeApproved(repo: string, tree: string): Promise<boolean>
  /**
   * Whether the ledger holds the tree - the content - of an approved commit of any repository.
   *
   * The lookup is not scoped to a repository on purpose: content that was approved once has
   * passed the gates, and a repository that takes that content over does not change it. A
   * transfer from one repository into another is such a case.
   */
  isTreeApprovedAnywhere(tree: string): Promise<boolean>
  listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]>

  // --- Tasks & incidents ---
  /** Unguarded write of a task (an upsert). Prefer `putTaskIfMatch` for concurrent work. */
  putTask(task: Task): Promise<Task>
  /** Read a task with the revision that guards the next write. */
  getTask(id: string): Promise<StoredDoc<Task> | undefined>
  /** All tasks matching the filter, each with its revision. */
  listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]>
  /** Optional key-only listing of every task id (avoids loading full task documents). */
  listTaskIds?(): Promise<string[]>
  /**
   * Guarded write of a task: it lands only when the stored revision still equals
   * `expectedRev` (undefined = the task must not exist yet).
   *
   * This is the atomicity the claim of a task rests on - two sessions that read the same
   * revision cannot both land, the second one gets a `ConflictError`.
   */
  putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void>
  /**
   * Optional guarded write of a task that is worth nothing later, such as a reservation: it answers
   * `false` while the server is offline instead of waiting in the outbox. A store without an outbox
   * leaves it out, and `putTaskIfMatch` serves there.
   */
  putTaskIfOnline?(task: Task, expectedRev: string | undefined): Promise<boolean>
  /**
   * Optional batched guarded write of tasks: persists every matching entry inside one atomic
   * backend transaction when supported (such as local SQLite), returning per-entry outcomes so
   * one conflicted entry does not block the rest.
   */
  putTasksIfMatch?(
    entries: ReadonlyArray<{ readonly task: Task; readonly expectedRev: string | undefined }>,
  ): Promise<
    Array<{ readonly id: string; readonly ok: boolean; readonly conflict?: boolean; readonly detail?: string }>
  >

  /** Unguarded write of an incident (an upsert). Prefer `putIncidentIfMatch` for concurrent work. */
  putIncident(incident: Incident): Promise<Incident>
  /** Read an incident with the revision that guards the next write. */
  getIncident(id: string): Promise<StoredDoc<Incident> | undefined>
  /** All incidents matching the filter, each with its revision. */
  listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]>
  /** Guarded write of an incident - the incident twin of `putTaskIfMatch`. */
  putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void>

  // --- Memories (the shared long-term memory of every worktree) ---
  /**
   * Create a memory. Never an update.
   *
   * A memory is a state from the past: its bytes are written once and stay. A memory that turns
   * out to be wrong is superseded by a *new* memory that names the old one in `supersedes`.
   * A second write of the same id is a `ConflictError`, not an overwrite.
   */
  putMemory(memory: Memory): Promise<StoredDoc<Memory>>
  /** Read a memory with the revision that guards the next write. */
  getMemory(id: string): Promise<StoredDoc<Memory> | undefined>
  /** All memories matching the filter, each with its revision. */
  listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]>

  /**
   * The changes of one work database since a cursor.
   *
   * Optional: a store that does not know the feed - a service of an older release - simply
   * does not have the method, and the caller falls back to the full pull. The feed carries
   * the revision of every changed document, so an incremental pull needs no round trip per
   * document.
   */
  changesSince?(db: ChangeDb, since: string | undefined): Promise<ChangeFeed>
}

/** High-volume machine-generated chain omitted from default human task lists unless explicitly requested. */
export const AUDIT_PLANS_CHAIN = "audit-plans"
