/**
 * The declarations of the pilot of reqflect — pure data, no code.
 *
 * The map names the rows of rattorney that govern a command of the command line and a
 * route of the service. It is static on purpose: the host knows its own rows without
 * asking reqflect, and a rattorney without reqflect names them just the same
 * (SRQ-RFL-003). Nothing here imports reqflect — the dependency of the pilot is the one
 * way round.
 */

/** The rows that govern the commands of the command line. */
export const CLI_SRQ_MAP: Readonly<Record<string, readonly string[]>> = {
  // The list of the tasks carries the summaries, never the bodies.
  "task list": ["SRQ-RAT-014"],
  // The ready queue leaves out the tasks whose predecessors are not closed.
  "task ready": ["SRQ-RAT-010"],
  // The new task is a record in the shared store, its predecessors keep it out of the
  // ready queue, and its checks are what guard its closing.
  "task create": ["SRQ-RAT-003", "SRQ-RAT-010", "SRQ-RAT-043"],
  // The status shows the state of the latest message and what it blocks.
  "request status": ["SRQ-RAT-002"],
  // The health output names the degradation, the queued writes and the parked conflicts.
  "store health": ["SRQ-RAT-134", "SRQ-RAT-003"],
  // The sync hands each queued write to the remote server in the order the writes were made.
  sync: ["SRQ-RAT-130"],
  // The conflicts are the writes the remote server refused, kept with the version of the remote server.
  "conflict list": ["SRQ-RAT-131"],
}

/** The rows that govern the routes of the service. */
export const ROUTE_SRQ_MAP: Readonly<Record<string, readonly string[]>> = {
  // The liveness probe of the service and of the store behind it.
  "/health": ["SRQ-RAT-003", "SRQ-RAT-134"],
  // The health of the store is a protected route, and its answer names the cache.
  "/health/store": ["SRQ-RAT-003", "SRQ-RAT-134"],
  // The ongoing work is the one thing the read-only access may read.
  "/read/ongoing": ["SRQ-RAT-003"],
  // The store operations are the way of the clients to the store — and they are protected.
  "/store/*": ["SRQ-RAT-003"],
  // The MCP tools are one of the interfaces of the request tools — and they are protected.
  "/mcp": ["SRQ-RAT-004", "SRQ-RAT-003"],
}

/**
 * The rows that govern a command of the command line.
 *
 * An unknown command has no rows: the caller is told so, and the command runs anyway.
 */
export function srqsForCliCommand(command: string): readonly string[] {
  return CLI_SRQ_MAP[command] ?? []
}

/**
 * The rows that govern a route of the service.
 *
 * A route with a wildcard matches every route below it — `/store/*` governs
 * `/store/health` as well as `/store/listTasks`.
 */
export function srqsForRoute(route: string): readonly string[] {
  const exact = ROUTE_SRQ_MAP[route]
  if (exact) return exact
  for (const [pattern, srqs] of Object.entries(ROUTE_SRQ_MAP)) {
    if (!pattern.endsWith("/*")) continue
    if (route.startsWith(pattern.slice(0, -1))) return srqs
  }
  return []
}
