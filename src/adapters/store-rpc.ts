import type { MessageRecord } from "../core/model.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import type { WorkerStatus } from "../core/worker-status.js"
import {
  ConflictError,
  SchemaVersionError,
  StoreUnavailableError,
  type ApprovalToken,
  type ChangeDb,
  type CommitLedgerEntry,
  type IncidentFilter,
  type MessageFilter,
  type Store,
  type TaskFilter,
} from "../store/types.js"
import {
  REMOTE_ERROR_STATUS,
  isRemoteStoreOp,
  type RemoteErrorBody,
  type RemoteErrorKind,
} from "../store/remote-protocol.js"

/** The answer of one store operation: the status the service answers with and its body. */
export interface StoreOperationOutcome {
  status: number
  body: unknown
}

/** Raised when the arguments of an operation do not have the shape the operation needs. */
class InvalidStoreRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidStoreRequestError"
  }
}

/**
 * Raised when the store behind the service does not know an operation of the protocol.
 *
 * The store of an older release does not have the change feed; the service answers the
 * call the way it answers an operation it does not know (404, `unknown_op`), and the
 * client falls back to the full pull.
 */
class UnsupportedStoreOperationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsupportedStoreOperationError"
  }
}

/** Read a string argument, or refuse the call when it is missing. */
function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== "string" || !value) {
    throw new InvalidStoreRequestError(`the argument "${key}" is missing`)
  }
  return value
}

/** Read an optional string argument (a string, or nothing at all). */
function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new InvalidStoreRequestError(`the argument "${key}" is not a string`)
  }
  return value
}

/** Read an object argument, or refuse the call when it is missing. */
function requireObject<T>(args: Record<string, unknown>, key: string): T {
  const value = args[key]
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidStoreRequestError(`the argument "${key}" is missing`)
  }
  return value as T
}

/** Read an optional filter argument (an object, or nothing at all). */
function optionalObject<T extends object>(args: Record<string, unknown>, key: string): T | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidStoreRequestError(`the argument "${key}" is not an object`)
  }
  return value as T
}

/** Read an optional boolean argument, or refuse the call when it is not one. */
function optionalBoolean(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== "boolean") {
    throw new InvalidStoreRequestError(`the argument "${key}" is not a boolean`)
  }
  return value
}

/** Read an optional revision argument: a string, or nothing (the document must not exist). */
function optionalRevision(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new InvalidStoreRequestError(`the argument "${key}" is not a revision`)
  }
  return value
}

/** The body of a failure, in the terms the remote client maps back. */
function failure(kind: RemoteErrorKind, message: string, extra?: Partial<RemoteErrorBody["error"]>): RemoteErrorBody {
  return { error: { kind, message, ...extra } }
}

/**
 * Run one operation of the store and answer it the way the service answers.
 *
 * The operation names are the ones of `REMOTE_STORE_OPS`; the arguments arrive as JSON, so
 * every one of them is read defensively - a malformed call is a refusal (400), never a
 * half-applied write.
 */
export async function runStoreOperation(
  op: string,
  args: Record<string, unknown>,
  store: Store,
): Promise<StoreOperationOutcome> {
  if (!isRemoteStoreOp(op)) {
    return {
      status: REMOTE_ERROR_STATUS.unknown_op,
      body: failure("unknown_op", `The operation "${op}" does not exist.`),
    }
  }

  try {
    const body = await dispatch(op, args, store)
    return { status: 200, body: body ?? null }
  } catch (err) {
    if (err instanceof InvalidStoreRequestError) {
      return {
        status: REMOTE_ERROR_STATUS.invalid_request,
        body: failure("invalid_request", err.message),
      }
    }
    if (err instanceof UnsupportedStoreOperationError) {
      return {
        status: REMOTE_ERROR_STATUS.unknown_op,
        body: failure("unknown_op", err.message),
      }
    }
    if (err instanceof ConflictError) {
      return {
        status: REMOTE_ERROR_STATUS.conflict,
        body: failure("conflict", err.message, { documentId: err.documentId }),
      }
    }
    if (err instanceof SchemaVersionError) {
      return {
        status: REMOTE_ERROR_STATUS.schema_version,
        body: failure("schema_version", err.message, {
          documentId: err.documentId,
          foundVersion: err.foundVersion,
          supportedVersion: err.supportedVersion,
        }),
      }
    }
    if (err instanceof StoreUnavailableError) {
      return {
        status: REMOTE_ERROR_STATUS.unavailable,
        body: failure("unavailable", err.message),
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    return { status: REMOTE_ERROR_STATUS.internal, body: failure("internal", message) }
  }
}

/** The switch of the operations - one branch per method of the store interface. */
async function dispatch(
  op: string,
  args: Record<string, unknown>,
  store: Store,
): Promise<unknown> {
  switch (op) {
    case "init":
      await store.init()
      return null
    case "health":
      return await store.health()
    case "putMessage":
      return await store.putMessage(requireObject<MessageRecord>(args, "record"))
    case "getMessage":
      // The plain record: the wire format of this operation is older than the revision it
      // now carries, and a client of the older release must keep working.
      return (await store.getMessage(requireString(args, "id")))?.value ?? null
    case "getMessageWithRev":
      return (await store.getMessage(requireString(args, "id"))) ?? null
    case "putMessageIfMatch":
      await store.putMessageIfMatch(
        requireObject<MessageRecord>(args, "record"),
        optionalRevision(args, "expectedRev"),
      )
      return null
    case "listMessagesBySession":
      return await store.listMessagesBySession(requireString(args, "sessionId"))
    case "listAllMessages":
      return await store.listAllMessages(optionalObject<MessageFilter>(args, "filter"))
    case "findMessageByRequestId":
      return (await store.findMessageByRequestId(requireString(args, "requestId"))) ?? null
    case "putApprovalToken":
      await store.putApprovalToken(requireObject<ApprovalToken>(args, "token"))
      return null
    case "getApprovalToken":
      return (
        (await store.getApprovalToken(
          requireString(args, "repo"),
          optionalBoolean(args, "pending", false),
        )) ?? null
      )
    case "deleteApprovalToken":
      await store.deleteApprovalToken(
        requireString(args, "repo"),
        optionalBoolean(args, "pending", false),
      )
      return null
    case "recordApprovedCommit":
      await store.recordApprovedCommit(requireObject<CommitLedgerEntry>(args, "entry"))
      return null
    case "isCommitApproved":
      return await store.isCommitApproved(requireString(args, "repo"), requireString(args, "sha"))
    case "isTreeApproved":
      return await store.isTreeApproved(requireString(args, "repo"), requireString(args, "tree"))
    case "isTreeApprovedAnywhere":
      return await store.isTreeApprovedAnywhere(requireString(args, "tree"))
    case "listApprovedCommits":
      return await store.listApprovedCommits(requireString(args, "repo"))
    case "putTask":
      return await store.putTask(requireObject<Task>(args, "task"))
    case "getTask":
      return (await store.getTask(requireString(args, "id"))) ?? null
    case "listTasks":
      return await store.listTasks(optionalObject<TaskFilter>(args, "filter"))
    case "listTaskIds":
      return store.listTaskIds ? await store.listTaskIds() : (await store.listTasks()).map((doc) => doc.value.id)
    case "putTaskIfMatch":
      await store.putTaskIfMatch(
        requireObject<Task>(args, "task"),
        optionalRevision(args, "expectedRev"),
      )
      return null
    case "putIncident":
      return await store.putIncident(requireObject<Incident>(args, "incident"))
    case "getIncident":
      return (await store.getIncident(requireString(args, "id"))) ?? null
    case "listIncidents":
      return await store.listIncidents(optionalObject<IncidentFilter>(args, "filter"))
    case "putIncidentIfMatch":
      await store.putIncidentIfMatch(
        requireObject<Incident>(args, "incident"),
        optionalRevision(args, "expectedRev"),
      )
      return null
    case "putMemory":
      return await store.putMemory(requireObject<Memory>(args, "memory"))
    case "getMemory":
      return (await store.getMemory(requireString(args, "id"))) ?? null
    case "listMemories":
      return await store.listMemories(optionalObject<MemoryFilter>(args, "filter"))
    case "putWorkerStatus":
      return await store.putWorkerStatus(requireObject<WorkerStatus>(args, "worker"))
    case "getWorkerStatus":
      return (await store.getWorkerStatus(requireString(args, "id"))) ?? null
    case "listWorkerStatuses":
      return await store.listWorkerStatuses()
    case "changesSince":
      return await runChangesSince(args, store)
    default:
      // The name was checked before the call; this branch only exists for the compiler.
      throw new InvalidStoreRequestError(`the operation "${op}" does not exist.`)
  }
}

/** The work databases the change feed knows. */
const CHANGE_DBS: readonly ChangeDb[] = ["tasks", "incidents", "memories", "workers"]

/**
 * The change feed of one work database - the deltas since a cursor.
 *
 * A store that does not know the feed answers 404 (`unknown_op`), and the client falls
 * back to the full pull.
 */
async function runChangesSince(
  args: Record<string, unknown>,
  store: Store,
): Promise<unknown> {
  if (!store.changesSince) {
    throw new UnsupportedStoreOperationError(
      "The store does not know the change feed - the client falls back to the full pull.",
    )
  }
  const db = requireString(args, "db")
  if (!CHANGE_DBS.includes(db as ChangeDb)) {
    throw new InvalidStoreRequestError(
      `the argument "db" must name a work database (${CHANGE_DBS.join(", ")})`,
    )
  }
  return await store.changesSince(db as ChangeDb, optionalString(args, "since"))
}
