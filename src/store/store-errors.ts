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
