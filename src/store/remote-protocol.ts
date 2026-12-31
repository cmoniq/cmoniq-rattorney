/**
 * The wire protocol of the remote HTTP store.
 *
 * The client (`src/store/remote.ts`) and the service (`src/adapters/store-rpc.ts`) agree on
 * the operation names and on the error kinds. The list lives here, in one place, so that the
 * two sides cannot drift apart: an operation that exists on one side only is a call that
 * fails at runtime, and the failure would look like an outage.
 */

/** Every operation of the `Store` interface, as it travels over HTTP. */
export const REMOTE_STORE_OPS = [
  "init",
  "health",
  "putMessage",
  "getMessage",
  "getMessageWithRev",
  "putMessageIfMatch",
  "listMessagesBySession",
  "listAllMessages",
  "findMessageByRequestId",
  "putApprovalToken",
  "getApprovalToken",
  "deleteApprovalToken",
  "recordApprovedCommit",
  "isCommitApproved",
  "isTreeApproved",
  "isTreeApprovedAnywhere",
  "listApprovedCommits",
  "putTask",
  "getTask",
  "listTasks",
  "listTaskIds",
  "putTaskIfMatch",
  "putIncident",
  "getIncident",
  "listIncidents",
  "putIncidentIfMatch",
  "putMemory",
  "getMemory",
  "listMemories",
  "putWorkerStatus",
  "getWorkerStatus",
  "listWorkerStatuses",
  "changesSince",
] as const

/** The name of one operation of the remote store. */
export type RemoteStoreOp = (typeof REMOTE_STORE_OPS)[number]

/** Whether a name is one of the known operations. */
export function isRemoteStoreOp(op: string): op is RemoteStoreOp {
  return (REMOTE_STORE_OPS as readonly string[]).includes(op)
}

/**
 * The kinds of failure the service reports.
 *
 * The kind decides how the client reads the answer: a conflict is a refusal the caller can
 * act on, an outage is not. The HTTP status alone would not carry that distinction - a 409
 * from a proxy means something else entirely.
 */
export type RemoteErrorKind =
  | "conflict"
  | "schema_version"
  | "unavailable"
  | "invalid_request"
  | "unknown_op"
  | "internal"

/** The body of a failed call: what went wrong, in the terms the client maps back. */
export interface RemoteErrorBody {
  error: {
    kind: RemoteErrorKind
    message: string
    /** The document the failure belongs to, when the failure names one. */
    documentId?: string
    /** The schema version found in the document, when the failure is a schema mismatch. */
    foundVersion?: number
    /** The schema version this package supports, when the failure is a schema mismatch. */
    supportedVersion?: number
  }
}

/** The HTTP status the service answers a failure with. */
export const REMOTE_ERROR_STATUS: Record<RemoteErrorKind, number> = {
  conflict: 409,
  schema_version: 422,
  unavailable: 503,
  invalid_request: 400,
  unknown_op: 404,
  internal: 500,
}
