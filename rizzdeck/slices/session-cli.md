The commands take the session with `--session`; when omitted, `ide-adapter` resolves it from the
environment (`RATTORNEY_SESSION_ID`, `OPENCODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`,
`ANTIGRAVITY_CONVERSATION_ID`, `CODEX_THREAD_ID`) or the current `session/<slug>` worktree branch,
and refuses with an instruction when none matches. Use one session id for the whole conversation.
