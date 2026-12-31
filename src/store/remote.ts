import type { MessageRecord } from "../core/model.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import type { WorkerStatus } from "../core/worker-status.js"
import {
  ConflictError,
  SchemaVersionError,
  StoreAuthError,
  StoreUnavailableError,
  UnknownOpError,
  type ApprovalToken,
  type ChangeDb,
  type ChangeFeed,
  type CommitLedgerEntry,
  type IncidentFilter,
  type MessageFilter,
  type Store,
  type StoreHealth,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"
import { type RemoteErrorBody, type RemoteStoreOp } from "./remote-protocol.js"
import { storeHeaders } from "./http-headers.js"

export interface RemoteHttpStoreOptions {
  /** The address of the rattorney HTTP service (without a trailing slash). */
  url: string
  /** The bearer token the service expects. */
  token: string
  /** How long a call may take before it counts as an outage. */
  timeoutMs?: number
}

/**
 * The Store over the rattorney HTTP service.
 *
 * A workstation agent, a CLI and a git hook talk to the service instead of CouchDB: the
 * service holds the database credentials, the clients hold only a bearer token. The error
 * semantics of the interface are kept - a conflict stays a conflict, a schema mismatch stays
 * a schema mismatch, and everything that cannot be reached is an outage.
 */
export class RemoteHttpStore implements Store {
  /** The address of the service - the commit gate names it when it refuses a commit. */
  readonly endpoint: string
  private readonly apiToken: string
  private readonly timeoutMs: number

  constructor(options: RemoteHttpStoreOptions) {
    this.endpoint = options.url.replace(/\/+$/, "")
    this.apiToken = options.token
    this.timeoutMs = options.timeoutMs ?? 5000
  }

  /**
   * Call one operation of the service and translate its answer back into the interface.
   *
   * The translation is the whole point of this class: the caller of the store must not have
   * to know that the documents live behind HTTP.
   */
  private async call<T>(
    op: RemoteStoreOp,
    args: Record<string, unknown> = {},
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const effectiveTimeoutMs = timeoutOverrideMs ?? this.timeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs)
    try {
      const headers = storeHeaders(`Bearer ${this.apiToken}`, "application/json")
      // connection: outside — the service of rattorney itself
      const res = await fetch(`${this.endpoint}/store/${op}`, {
        method: "POST",
        headers,
        body: JSON.stringify(args),
        signal: controller.signal,
      })
      const text = await res.text()
      let parsed: unknown = null
      if (text) {
        try {
          parsed = JSON.parse(text) as unknown
        } catch {
          parsed = null
        }
      }
      if (res.status === 200) return parsed as T
      throw this.toError(res.status, parsed, op)
    } catch (err) {
      if (
        err instanceof StoreUnavailableError ||
        err instanceof ConflictError ||
        err instanceof SchemaVersionError ||
        err instanceof StoreAuthError ||
        err instanceof UnknownOpError
      ) {
        throw err
      }
      const reason = describeFetchError(err, controller.signal.aborted, effectiveTimeoutMs)
      throw new StoreUnavailableError(
        `The rattorney service at ${this.endpoint} could not be reached (${op}): ${reason}`,
        err,
        { operation: op, reason },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  /** Translate a failed answer of the service into the error of the store interface. */
  private toError(status: number, body: unknown, op: RemoteStoreOp): Error {
    const remote = (body as RemoteErrorBody | null)?.error
    const message = remote?.message ?? `HTTP ${status}`
    if (status === 401 || status === 403) {
      return new StoreAuthError(
        `The rattorney service at ${this.endpoint} rejected the API token (${op}, HTTP ${status}).`,
      )
    }
    if (status === 409) {
      return new ConflictError(remote?.documentId ?? "", message)
    }
    if (status === 404) {
      // The service answers an operation it does not know with 404: the client falls back
      // to the operation the older release knows.
      return new UnknownOpError(op, message)
    }
    if (status === 422) {
      return new SchemaVersionError(
        remote?.foundVersion ?? 0,
        remote?.supportedVersion ?? 0,
        remote?.documentId ?? "",
      )
    }
    if (status >= 500) {
      const reason = `HTTP ${status}: ${message}`
      return new StoreUnavailableError(
        `The rattorney service at ${this.endpoint} failed (${op}, ${reason})`,
        undefined,
        { operation: op, reason },
      )
    }
    return new Error(`The rattorney service at ${this.endpoint} refused the call (${op}): ${message}`)
  }

  /** A result the service answers with `null` stands for "nothing". */
  private static absent<T>(value: T | null): T | undefined {
    return value === null ? undefined : value
  }

  async init(): Promise<void> {
    await this.call("init")
  }

  async health(timeoutMs?: number): Promise<StoreHealth> {
    const effectiveTimeoutMs = timeoutMs !== undefined ? Math.min(this.timeoutMs, timeoutMs) : undefined
    try {
      const health = await this.call<StoreHealth>("health", {}, effectiveTimeoutMs)
      return { ...health, backend: health.backend || "remote", endpoint: health.endpoint ?? this.endpoint }
    } catch (err) {
      return {
        ok: false,
        backend: "remote",
        endpoint: this.endpoint,
        detail:
          err instanceof StoreUnavailableError
            ? (err.reason ?? err.message)
            : err instanceof Error
              ? err.message
              : String(err),
      }
    }
  }

  // --- Request contract records ---

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    return await this.call<MessageRecord>("putMessage", { record })
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    try {
      return RemoteHttpStore.absent(
        await this.call<StoredDoc<MessageRecord> | null>("getMessageWithRev", { id }),
      )
    } catch (err) {
      // A service of the older release knows the record but not its revision: the record is
      // then read without a guard, and the write of it falls back to the unguarded one.
      if (!(err instanceof UnknownOpError)) throw err
      const record = RemoteHttpStore.absent(await this.call<MessageRecord | null>("getMessage", { id }))
      return record ? { value: record } : undefined
    }
  }

  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    if (expectedRev === undefined) {
      // Nothing to compare against: the write cannot be guarded, so it is the plain one.
      await this.putMessage(record)
      return
    }
    try {
      await this.call("putMessageIfMatch", { record, expectedRev })
    } catch (err) {
      // A service of the older release cannot guard the write; the serialisation of the
      // writers of a record is what keeps the merge whole there.
      if (!(err instanceof UnknownOpError)) throw err
      await this.putMessage(record)
    }
  }

  /**
   * The guarded write without the fallback of the older service.
   *
   * `putMessageIfMatch` degrades to the unguarded write when it cannot state a revision -
   * and an unguarded write overwrites the other writer's change. The replay of the outbox
   * may not do that (offline-mode.md §10.1: a missing revision never means overwrite), so
   * it uses this method: a board that cannot guard the write refuses it.
   */
  async putMessageIfMatchStrict(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    await this.call("putMessageIfMatch", { record, expectedRev })
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    return await this.call<MessageRecord[]>("listMessagesBySession", { sessionId })
  }

  async listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]> {
    return await this.call<MessageRecord[]>("listAllMessages", { filter: filter ?? {} })
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    return RemoteHttpStore.absent(
      await this.call<MessageRecord | null>("findMessageByRequestId", { requestId }),
    )
  }

  // --- Commit approval tokens & ledger ---

  async putApprovalToken(token: ApprovalToken): Promise<void> {
    await this.call("putApprovalToken", { token })
  }

  async getApprovalToken(repo: string, pending?: boolean): Promise<ApprovalToken | undefined> {
    return RemoteHttpStore.absent(
      await this.call<ApprovalToken | null>("getApprovalToken", { repo, pending: pending ?? false }),
    )
  }

  async deleteApprovalToken(repo: string, pending?: boolean): Promise<void> {
    await this.call("deleteApprovalToken", { repo, pending: pending ?? false })
  }

  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    await this.call("recordApprovedCommit", { entry })
  }

  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    return await this.call<boolean>("isCommitApproved", { repo, sha })
  }

  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    return await this.call<boolean>("isTreeApproved", { repo, tree })
  }

  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    return await this.call<boolean>("isTreeApprovedAnywhere", { tree })
  }

  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    return await this.call<CommitLedgerEntry[]>("listApprovedCommits", { repo })
  }

  // --- Tasks ---

  async putTask(task: Task): Promise<Task> {
    return await this.call<Task>("putTask", { task })
  }

  async getTask(id: string): Promise<StoredDoc<Task> | undefined> {
    return RemoteHttpStore.absent(await this.call<StoredDoc<Task> | null>("getTask", { id }))
  }

  async listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]> {
    return await this.call<StoredDoc<Task>[]>("listTasks", { filter: filter ?? {} })
  }

  async listTaskIds(): Promise<string[]> {
    try {
      return await this.call<string[]>("listTaskIds")
    } catch (err) {
      if (err instanceof UnknownOpError) {
        return (await this.listTasks()).map((doc) => doc.value.id)
      }
      throw err
    }
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    await this.call("putTaskIfMatch", { task, expectedRev: expectedRev ?? null })
  }

  // --- Incidents ---

  async putIncident(incident: Incident): Promise<Incident> {
    return await this.call<Incident>("putIncident", { incident })
  }

  async getIncident(id: string): Promise<StoredDoc<Incident> | undefined> {
    return RemoteHttpStore.absent(await this.call<StoredDoc<Incident> | null>("getIncident", { id }))
  }

  async listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]> {
    return await this.call<StoredDoc<Incident>[]>("listIncidents", { filter: filter ?? {} })
  }

  async putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void> {
    await this.call("putIncidentIfMatch", { incident, expectedRev: expectedRev ?? null })
  }

  // --- Memories ---

  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    return await this.call<StoredDoc<Memory>>("putMemory", { memory })
  }

  async getMemory(id: string): Promise<StoredDoc<Memory> | undefined> {
    return RemoteHttpStore.absent(await this.call<StoredDoc<Memory> | null>("getMemory", { id }))
  }

  async listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    return await this.call<StoredDoc<Memory>[]>("listMemories", { filter: filter ?? {} })
  }

  // --- External worker status heartbeats ---

  async putWorkerStatus(worker: WorkerStatus): Promise<WorkerStatus> {
    return await this.call<WorkerStatus>("putWorkerStatus", { worker })
  }

  async getWorkerStatus(id: string): Promise<StoredDoc<WorkerStatus> | undefined> {
    try {
      return RemoteHttpStore.absent(await this.call<StoredDoc<WorkerStatus> | null>("getWorkerStatus", { id }))
    } catch (err) {
      if (err instanceof UnknownOpError) return undefined
      throw err
    }
  }

  async listWorkerStatuses(): Promise<StoredDoc<WorkerStatus>[]> {
    try {
      return await this.call<StoredDoc<WorkerStatus>[]>("listWorkerStatuses")
    } catch (err) {
      if (err instanceof UnknownOpError) return []
      throw err
    }
  }

  // --- The change feed ---

  /**
   * The changes of one work database since a cursor.
   *
   * A service of the older release does not know the operation and answers 404; the caller
   * reads that as an `UnknownOpError` and falls back to the full pull.
   */
  async changesSince(db: ChangeDb, since: string | undefined): Promise<ChangeFeed> {
    return await this.call<ChangeFeed>("changesSince", { db, since: since ?? null })
  }
}

/** Describe a network or timeout failure concisely for outage logs and error messages. */
function describeFetchError(err: unknown, aborted: boolean, timeoutMs: number): string {
  if (aborted) return `timeout after ${timeoutMs} ms`
  const base = err instanceof Error ? err.message : String(err)
  const causeCode =
    err instanceof Error && typeof (err as { cause?: { code?: unknown } }).cause?.code === "string"
      ? (err as { cause: { code: string } }).cause.code
      : undefined
  return causeCode && !base.includes(causeCode) ? `${base} (${causeCode})` : base
}
