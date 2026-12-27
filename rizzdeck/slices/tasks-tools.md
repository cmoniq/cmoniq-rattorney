The same work as agent tools. A listing carries only the compact summary, `get_task` the full record:

- **Read:** `list_tasks`, `list_ready_tasks`, `get_task` (with `diff` and `since`), `get_task_history`
- **Write:** `create_task` (accepts `wakeUp` on `backlog`/`blocked` tasks), `claim_task`, `release_task`, `update_task` (a check by `index` or `check`,
  `newCheck`, a note, the status, `blockedBy`, `project`, `chain` - `chain: null` clears it, `wakeUp` - `wakeUp: null` clears it and `wakeUp.snoozedUntil` snoozes), `close_task`
