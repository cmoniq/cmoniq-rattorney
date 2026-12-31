import { createContractPublisher } from "./contract-publisher.js"
import { readWorktreeFacts } from "../hooks/git.js"
import type { MessageRecord } from "../core/model.js"
import type { RattorneyMcpDeps } from "./mcp-types.js"

// The session property of the tool schemas belongs to the core of the contract: the face
// of the contract with an agent is one face.
export { SESSION_PROPERTY } from "./request-tool-core.js"

/**
 * Publish the contract state of the session to the rizzstructions service.
 *
 * The service decides what is due for the session, and it can only do that with a state that
 * is current: the publication follows every change of the contract. The publication is
 * best-effort - a service that is not there costs the phase of the request, nothing more.
 */
export async function publishContractState(session: string, deps: RattorneyMcpDeps): Promise<void> {
  const publisher = createContractPublisher({ engine: deps.engine, store: deps.store })
  await publisher.publish(session)
}

/** The environment that names the session of the MCP server, when there is one. */
function sessionFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = env.RATTORNEY_SESSION_ID?.trim() || env.OPENCODE_SESSION_ID?.trim() || env.CODEX_THREAD_ID?.trim()
  return named || undefined
}

/**
 * The session that works in the checkout the server runs in.
 *
 * A server that is started in the workspace of a session - the way OpenCode starts a local
 * MCP server, with the working directory of the workspace - belongs to that workspace. The
 * records of the store know which session wrote in that checkout, and the session that waits
 * for a reading is the one that is talking now.
 *
 * The worktrees of one repository share the work of the sessions: a session that works in a
 * linked worktree must be found from the server of the primary checkout too (SRQ-RAT-188).
 *
 * The lookup is a fallback: a session that names itself in the call or in the environment is
 * always the better answer.
 */
async function sessionOfWorkspace(deps: RattorneyMcpDeps): Promise<string | undefined> {
  const cwd = deps.repoRoot
  if (!cwd) return undefined
  try {
    const facts = readWorktreeFacts(cwd)
    const repoRoot = facts?.repoRoot ?? cwd
    const records = facts?.repoCommon
      ? await deps.store.listAllMessages({ repoCommon: facts.repoCommon })
      : await deps.store.listAllMessages({ repo: repoRoot })
    if (records.length === 0) return undefined
    const waiting = records.filter(waitsForReading)
    const candidates = waiting.length > 0 ? waiting : records
    return candidates[candidates.length - 1].session
  } catch {
    // A store that cannot be read leaves the session to the call itself.
    return undefined
  }
}

/**
 * Whether the record waits for the reading of its session.
 *
 * A record with requests answered is done; a record with a response is a chat; a record that
 * was interrupted waits for nothing.
 */
function waitsForReading(record: MessageRecord): boolean {
  return record.requests.length === 0 && !record.response && !record.interrupted
}

/**
 * The session that a tool call or its environment names, or nothing.
 *
 * A reservation needs this one: a session that is only guessed from the checkout could be another
 * one, and the reservation would then keep out the very session that opened the task.
 */
export function namedSession(args: Record<string, unknown>, env?: NodeJS.ProcessEnv): string | undefined {
  const raw = args.session
  if (typeof raw === "string" && raw.trim()) return raw.trim()
  return sessionFromEnv(env)
}

/**
 * The session a tool call works on.
 *
 * The chain, from the strongest to the weakest:
 *
 * 1. the session the call names - the agent knows the id and passes it;
 * 2. the session the environment names - a server that is started per session;
 * 3. the session that works in the checkout the server runs in - the way OpenCode starts a
 *    local MCP server, in the working directory of the workspace;
 * 4. the session the server was started with - the fallback of the server.
 */
export async function resolveSession(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<string> {
  const named = namedSession(args, deps.env)
  if (named) return named
  const fromWorkspace = await sessionOfWorkspace(deps)
  if (fromWorkspace) return fromWorkspace
  return deps.defaultSession
}
