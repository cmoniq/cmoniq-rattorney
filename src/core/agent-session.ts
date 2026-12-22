/**
 * How a command knows that an agent runs it, and in which session.
 *
 * Every agentic IDE marks the commands it runs in their environment. The marks of the IDEs are
 * read directly: the hand-off of ide-adapter (`RATTORNEY_SESSION_ID`) needs its plugin, and a
 * plugin that is missing must not turn an agent into the owner.
 *
 * NOTE: Antigravity is not in the list - no variable of it is confirmed. Its commits are
 * recognised by the hand-off or by `rattorney.agent.email` in the git config.
 */

/** The variables that name the session, from the most explicit to the one of the IDE. */
export const AGENT_SESSION_VARIABLES = [
  "RATTORNEY_SESSION_ID",
  "OPENCODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
] as const

/** The variables that say "an agent runs this" without naming a session. */
export const AGENT_MARK_VARIABLES = ["CLAUDECODE"] as const

/** The session the environment names, or the empty text when it names none. */
export function agentSessionOf(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of AGENT_SESSION_VARIABLES) {
    const session = env[name]?.trim()
    if (session) return session
  }
  return ""
}

/** Whether an agent runs the command, with or without a session it names. */
export function isAgentEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return agentSessionOf(env) !== "" || AGENT_MARK_VARIABLES.some((name) => Boolean(env[name]?.trim()))
}
