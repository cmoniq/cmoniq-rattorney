The same work as agent tools. A listing carries only the compact summary, `get_task` the full record:

- **Read:** `list_tasks` (supports stored `status`, derived `effectiveStatus`, `handoffTo`, and `host`), `list_ready_tasks` (supports `host`), `get_task` (with `diff` and `since`; reserves an unclaimed `open` task for your session for 5 minutes), `get_task_history`
- **Write:** `create_task` (accepts `wakeUp` on `backlog`/`blocked` tasks `handoff` on unfinished tasks, and `conflictsWith`), `claim_task` (supports `ignoreHandoff` and `parallel`), `release_task` (optionally records `handoff`, `note`, and target `status` atomically), `update_task` (a check by `index` or `check`,
  `newCheck`, a note, the status, `blockedBy`, `conflictsWith`, `project`, `chain` - `chain: null` clears it, `wakeUp` - `wakeUp: null` clears it and `wakeUp.snoozedUntil` snoozes, `handoff` - `handoff: null` clears it), `close_task`
