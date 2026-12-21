import { outgoingHeaders } from "@cmoniq/cmoniq-logging"

/**
 * The headers of a call to the store.
 *
 * The trace of the run travels with the call, so the archive of the service names the trace
 * of the client that called it.
 */
export function storeHeaders(authorization?: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" }
  if (authorization) headers.Authorization = authorization
  if (contentType) headers["Content-Type"] = contentType
  const trace = outgoingHeaders()
  if (trace.traceparent) headers.traceparent = trace.traceparent
  if (trace.baggage) headers.baggage = trace.baggage
  return headers
}
