/** The answer of a git hook: the exit code and the text the agent reads. */
export interface HookOutcome {
  exitCode: number
  stderr?: string
  stdout?: string
  /** A note of the run: nothing went wrong, and nobody has to look (logged at INFO). */
  note?: string
  conclusion?: { sha: string; requestId: string; sessionId: string }
}
